import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DomainError,
  generateUuidV7,
  REJECTION_MESSAGES_ES,
  type AmenityReservationPolicy,
  type TenantContext,
} from '@mouvai/domain';
import {
  evaluateCancellation,
  evaluateModification,
  evaluateReservation,
  getLocalDateParts,
  resolveAmenityPolicy,
  type EvaluationInput,
  type RuleAmenity,
  type RuleAmenityDaySchedule,
  type RuleTenantSettings,
} from '@mouvai/rules';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { AccessService } from '../access/access.service.js';
import { assertAmenitiesInTenant } from '../../common/prisma/tenant-refs.js';
import { computeArrearsMonths, reservationLedgerRef } from '../billing/arrears.js';
import { releaseOccupancyInTx } from './occupancy-release.js';
import {
  chargeCents,
  ensureCleaningCharge,
  postCancellationFeeCharge,
  reverseUnpaidCleaningCharge,
  syncExtraGuestCharge,
  syncRentalFeeCharge,
} from '../billing/reservation-ledger.js';

export interface CreateReservationInput {
  unitId: string;
  personId: string;
  amenityIds: string[];
  startsAt: string;
  endsAt: string;
  declaredAttendees: number;
  attendees?: Array<{ name?: string; waPhone?: string }>;
  idempotencyKey?: string;
  excludeReservationId?: string;
}

export interface UpdateReservationInput {
  amenityIds: string[];
  startsAt: string;
  endsAt: string;
  declaredAttendees: number;
}

export interface CreateAdminBlockInput {
  amenityIds: string[];
  startsAt: string;
  endsAt: string;
  reason: string;
}

/** Local day keys covered by [startsAt, endsAt) — usually one, two when crossing midnight. */
function touchedDayKeys(startsAt: string, endsAt: string, timezone: string, startKey?: string): string[] {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  const keys = new Set<string>([startKey ?? getLocalDateParts(start, timezone).dayKey]);
  if (!Number.isNaN(end.getTime()) && end > start) {
    // Walk day by day (bounded: reservations are hours long; cap at 7 days defensively).
    for (let t = start.getTime() + 86_400_000, i = 0; t < end.getTime() && i < 7; t += 86_400_000, i++) {
      keys.add(getLocalDateParts(new Date(t), timezone).dayKey);
    }
    keys.add(getLocalDateParts(new Date(end.getTime() - 1), timezone).dayKey);
  }
  return Array.from(keys).sort();
}

/**
 * WS7/O5: las reglas de frecuencia (día/semana/mes) y de horas por día solo miran reservas cercanas al
 * inicio solicitado; las reservas pasadas de hace más de ~45 días no cambian ninguna decisión. El límite
 * superior queda abierto (reservas futuras activas, solapes). Devuelve null si la fecha no es válida.
 */
export const EXISTING_LOOKBACK_DAYS = 45;
export function existingWindowStart(startsAt: string | Date): Date | null {
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) return null;
  return new Date(start.getTime() - EXISTING_LOOKBACK_DAYS * 24 * 60 * 60_000);
}

/** WS7/O5: la restricción EXCLUDE de la BD rechazó un solape que las reglas no vieron (carrera extrema). */
export const SLOT_OVERLAP_CONSTRAINT = 'reservation_amenity_slots_no_overlap';
export function isSlotOverlapViolation(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err);
  return text.includes(SLOT_OVERLAP_CONSTRAINT);
}
function rethrowSlotConflict(err: unknown): never {
  if (isSlotOverlapViolation(err)) {
    throw new DomainError('SLOT_TAKEN', REJECTION_MESSAGES_ES['SLOT_TAKEN'], 409, { reason: 'DB_CONSTRAINT' });
  }
  throw err;
}

@Injectable()
export class ReservationsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(AccessService) private readonly accessService?: AccessService,
  ) {}

  private async buildEvaluationInput(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    input: CreateReservationInput,
    now: Date,
  ): Promise<EvaluationInput> {
    const windowStart = existingWindowStart(input.startsAt);
    const [
      tenant,
      settings,
      unit,
      allTenantAmenities,
      accessRules,
      combos,
      holidays,
      existing,
      ledgerEntries,
      depositAccount,
    ] = await Promise.all([
      tx.tenant.findUnique({ where: { id: ctx.tenantId } }),
      tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } }),
      tx.unit.findFirst({
        where: { id: input.unitId, tenantId: ctx.tenantId, isActive: true },
        include: { unitType: true, occupancies: true },
      }),
      tx.amenity.findMany({
        where: { tenantId: ctx.tenantId },
      }),
      tx.amenityAccessRule.findMany({
        where: { tenantId: ctx.tenantId, amenityId: { in: input.amenityIds } },
      }),
      tx.cleaningCombo.findMany({ where: { tenantId: ctx.tenantId } }),
      tx.tenantHoliday.findMany({ where: { tenantId: ctx.tenantId } }),
      tx.reservation.findMany({
        where: {
          tenantId: ctx.tenantId,
          ...(input.excludeReservationId ? { id: { not: input.excludeReservationId } } : {}),
          ...(windowStart ? { endsAt: { gte: windowStart } } : {}),
          status: {
            in: ['PENDING_APPROVAL', 'PENDING_PAYMENT', 'IN_REVIEW', 'CONFIRMED', 'COMPLETED', 'ADMIN_BLOCK'],
          },
        },
        include: { amenities: { select: { amenityId: true } } },
      }),
      tx.ledgerEntry.findMany({
        where: { tenantId: ctx.tenantId, unitId: input.unitId },
        select: { type: true, amountCents: true, dueDate: true, reference: true },
      }),
      tx.depositAccount.findUnique({
        where: { tenantId_unitId: { tenantId: ctx.tenantId, unitId: input.unitId } },
      }),
    ]);

    if (!tenant || !settings) {
      throw new DomainError(
        'TENANT_NOT_CONFIGURED',
        'El edificio no tiene parámetros configurados.',
        422,
      );
    }
    if (!unit) {
      throw new DomainError('UNIT_NOT_FOUND', 'Unidad no encontrada o inactiva.', 404);
    }
    const requestedSet = new Set(input.amenityIds);
    const amenities = allTenantAmenities.filter((a) => requestedSet.has(a.id));
    if (amenities.length !== input.amenityIds.length) {
      throw new DomainError('AMENITY_NOT_FOUND', 'Una o más áreas solicitadas no existen.', 404);
    }

    const mappedAmenities: RuleAmenity[] = amenities.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      capacity: a.capacity,
      maxDurationMinutes: a.maxDurationMinutes,
      schedule: (a.schedule as Record<string, RuleAmenityDaySchedule> | null) ?? null,
      frequency: (a.frequency as { period: 'DAY' | 'WEEK' | 'MONTH'; max: number } | null) ?? null,
      mode: a.mode,
      advancePolicy: a.advancePolicy,
      appliesGuestQuota: a.appliesGuestQuota,
      requiresDeposit: a.requiresDeposit,
      cleaningFeeCents: a.cleaningFeeCents,
      reservationPolicy: (a.reservationPolicy as AmenityReservationPolicy | null) ?? null,
      mutuallyExclusiveAmenityIds: a.mutuallyExclusiveAmenityIds ?? [],
    }));

    // R04 arrears (reservation-tagged entries are netted per reservation) and R05 deposit
    const arrearsMonths = computeArrearsMonths(ledgerEntries, now);

    return {
      now,
      timezone: tenant.timezone,
      tenant: {
        depositRequiredCents: settings.depositRequiredCents,
        arrearsToleranceMonths: settings.arrearsToleranceMonths,
        extraGuestDeclaredCents: settings.extraGuestDeclaredCents,
        generalAdvanceHours: settings.generalAdvanceHours,
        shortNoticeAdvanceMinutes: settings.shortNoticeAdvanceMinutes,
        frequencyWeekStart: settings.frequencyWeekStart,
        confirmWithCleaningCharge: settings.confirmWithCleaningCharge,
        cancellationPolicy: (settings.cancellationPolicy as RuleTenantSettings['cancellationPolicy']) ?? null,
        defaultReservationPolicy:
          (settings.defaultReservationPolicy as AmenityReservationPolicy | null) ?? null,
        demoteOwnerWithLongTermTenant: settings.demoteOwnerWithLongTermTenant,
      },
      person: { id: input.personId },
      unit: {
        id: unit.id,
        unitType: { code: unit.unitType.code, includedGuests: unit.unitType.includedGuests },
        arrearsMonths,
        depositBalanceCents: depositAccount?.balanceCents ?? 0,
        suspendedUntil: unit.suspendedUntil,
        occupancies: unit.occupancies.map((o) => ({
          personId: o.personId,
          unitId: o.unitId,
          role: o.role,
          validFrom: o.validFrom,
          validTo: o.validTo,
        })),
      },
      amenities: mappedAmenities,
      allTenantAmenities: allTenantAmenities.map((a) => ({
        id: a.id,
        reservationPolicy: (a.reservationPolicy as AmenityReservationPolicy | null) ?? null,
      })),
      accessRules: accessRules.map((r) => ({
        amenityId: r.amenityId,
        occupancyRole: r.occupancyRole,
        allowed: r.allowed,
      })),
      combos: combos.map((c) => ({
        id: c.id,
        amenityIds: c.amenityIds,
        feeCents: c.feeCents,
        capacityOverride: c.capacityOverride,
      })),
      holidays: holidays.map((h) => ({
        date: h.date,
        name: h.name,
        closed: h.closed,
        customHours: (h.customHours as RuleAmenityDaySchedule | null) ?? null,
      })),
      request: {
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        declaredAttendees: input.declaredAttendees,
      },
      existing: existing.map((e) => ({
        id: e.id,
        unitId: e.unitId ?? '',
        personId: e.personId,
        amenityIds: e.amenities.map((a) => a.amenityId),
        startsAt: e.startsAt,
        endsAt: e.endsAt,
        declaredAttendees: e.declaredAttendees,
        status: e.status,
      })),
    };
  }

  async simulate(ctx: TenantContext, input: CreateReservationInput, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const evalInput = await this.buildEvaluationInput(tx, ctx, input, now);
      const result = evaluateReservation(evalInput);
      if (!result.ok) {
        return {
          ok: false as const,
          code: result.code,
          message: REJECTION_MESSAGES_ES[result.code],
          details: result.details,
        };
      }
      return result;
    });
  }

  async create(ctx: TenantContext, input: CreateReservationInput, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      // Idempotency check
      if (input.idempotencyKey) {
        const existing = await tx.reservation.findUnique({
          where: {
            tenantId_idempotencyKey: {
              tenantId: ctx.tenantId,
              idempotencyKey: input.idempotencyKey,
            },
          },
          include: { amenities: true, attendees: true },
        });
        if (existing) {
          return existing;
        }
      }

      // Acquire deterministic transaction-scoped advisory locks per (tenant, amenity, local day)
      const tenant = await tx.tenant.findUnique({ where: { id: ctx.tenantId } });
      const dayKey = getLocalDateParts(
        new Date(input.startsAt),
        tenant?.timezone ?? 'America/Guayaquil',
      ).dayKey;
      const sortedAmenityIds = Array.from(new Set(input.amenityIds)).sort();
      // Lock order (deadlock-free): unit first (R08 frequency quotas are per unit and span
      // weeks/months), then every (amenity, local day) the booking touches (midnight crossing).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:unit:${input.unitId}`}))`;
      const dayKeys = touchedDayKeys(input.startsAt, input.endsAt, tenant?.timezone ?? 'America/Guayaquil', dayKey);
      for (const amenityId of sortedAmenityIds) {
        for (const dk of dayKeys) {
          const lockKey = `${ctx.tenantId}:${amenityId}:${dk}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        }
      }

      // Re-evaluate rules strictly INSIDE the lock
      const evalInput = await this.buildEvaluationInput(tx, ctx, input, now);
      const result = evaluateReservation(evalInput);
      if (!result.ok) {
        throw new DomainError(
          result.code,
          REJECTION_MESSAGES_ES[result.code],
          result.code === 'SLOT_TAKEN' ? 409 : 422,
          result.details,
        );
      }

      const settings = await tx.tenantSettings.findUniqueOrThrow({
        where: { tenantId: ctx.tenantId },
      });

      const reservationId = generateUuidV7(now.getTime());
      const holdExpiresAt =
        result.initialStatus === 'PENDING_PAYMENT'
          ? new Date(now.getTime() + settings.paymentProofDeadlineMinutes * 60_000)
          : null;

      const created = await tx.reservation.create({
        data: {
          id: reservationId,
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          personId: input.personId,
          startsAt: new Date(input.startsAt),
          endsAt: new Date(input.endsAt),
          declaredAttendees: input.declaredAttendees,
          status: result.initialStatus,
          channel: ctx.channel,
          totalCents: result.totalCents,
          charges: result.charges as unknown as Prisma.InputJsonValue,
          holdExpiresAt,
          idempotencyKey: input.idempotencyKey ?? null,
          amenities: {
            create: sortedAmenityIds.map((amenityId) => ({
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              amenityId,
            })),
          },
          attendees: input.attendees?.length
            ? {
                create: input.attendees.map((att) => ({
                  id: generateUuidV7(now.getTime()),
                  tenantId: ctx.tenantId,
                  name: att.name,
                  waPhone: att.waPhone,
                })),
              }
            : undefined,
        },
        include: { amenities: true, attendees: true },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_CREATED',
          entity: 'Reservation',
          entityId: created.id,
          channel: ctx.channel,
          after: {
            status: created.status,
            totalCents: created.totalCents,
            amenityIds: sortedAmenityIds,
          },
        },
      });

      // P-12: extra guests go to the unit account as a pending charge (reservation still issued).
      await syncExtraGuestCharge(tx, {
        tenantId: ctx.tenantId,
        unitId: input.unitId,
        reservationId: created.id,
        targetCents: chargeCents(result.charges, 'EXTRA_GUEST'),
        now,
      });

      // ADR-0008: a reservation confirmed with a cleaning charge posts that charge to the unit account
      // now. Without the flag the cleaning charge is posted when the payment is approved.
      if (result.initialStatus === 'CONFIRMED') {
        await ensureCleaningCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          reservationId: created.id,
          cleaningCents: chargeCents(result.charges, 'CLEANING'),
          now,
        });
        await syncRentalFeeCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          reservationId: created.id,
          targetCents: chargeCents(result.charges, 'RENTAL_FEE'),
          now,
        });
      }

      if (created.status === 'CONFIRMED' && this.accessService) {
        await this.accessService.issueCredentialForReservationInTx(tx, ctx, created.id, now);
      }

      return created;
    }).catch(rethrowSlotConflict);
  }

  async listCalendar(
    ctx: TenantContext,
    params: { from?: string; to?: string; amenityId?: string } = {},
  ) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.reservation.findMany({
        where: {
          tenantId: ctx.tenantId,
          ...(params.from ? { endsAt: { gt: new Date(params.from) } } : {}),
          ...(params.to ? { startsAt: { lt: new Date(params.to) } } : {}),
          ...(params.amenityId
            ? { amenities: { some: { amenityId: params.amenityId } } }
            : {}),
        },
        include: {
          unit: { select: { id: true, number: true } },
          person: { select: { id: true, fullName: true, waPhone: true } },
          amenities: { include: { amenity: { select: { id: true, code: true, name: true } } } },
          credentials: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { id: true, employeeNo: true, code: true, syncStatus: true },
          },
        },
        orderBy: { startsAt: 'asc' },
      }),
    );
  }

  async createAdminBlock(ctx: TenantContext, input: CreateAdminBlockInput, now: Date = new Date()) {
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    if (endsAt <= startsAt) {
      throw new DomainError('INVALID_BLOCK_RANGE', 'El fin del bloqueo debe ser posterior al inicio.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      await assertAmenitiesInTenant(tx, ctx.tenantId, input.amenityIds);
      const id = generateUuidV7(now.getTime());
      const block = await tx.reservation.create({
        data: {
          id,
          tenantId: ctx.tenantId,
          startsAt,
          endsAt,
          declaredAttendees: 0,
          status: 'ADMIN_BLOCK',
          channel: ctx.channel,
          cancellationReason: input.reason,
          amenities: {
            create: Array.from(new Set(input.amenityIds)).map((amenityId) => ({
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              amenityId,
            })),
          },
        },
        include: { amenities: true },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'ADMIN_BLOCK_CREATED',
          entity: 'Reservation',
          entityId: block.id,
          channel: ctx.channel,
          after: { reason: input.reason, amenityIds: input.amenityIds },
        },
      });
      return block;
    }).catch(rethrowSlotConflict);
  }

  async cancel(
    ctx: TenantContext,
    reservationId: string,
    reason: string,
    now: Date = new Date(),
    options?: { waiveFee?: boolean; waiveReason?: string },
  ) {
    if (!reason.trim()) {
      throw new DomainError('CANCELLATION_REASON_REQUIRED', 'Debes indicar un motivo de cancelación.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.reservation.findFirst({
        where: { id: reservationId, tenantId: ctx.tenantId },
        include: { amenities: { include: { amenity: true } } },
      });
      if (!existing) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
      }
      const CANCELLABLE = ['PENDING_APPROVAL', 'PENDING_PAYMENT', 'IN_REVIEW', 'CONFIRMED', 'ADMIN_BLOCK'] as const;
      if (!(CANCELLABLE as readonly string[]).includes(existing.status)) {
        throw new DomainError(
          'RESERVATION_NOT_CANCELLABLE',
          'Esta reserva ya no se puede cancelar (cancelada, expirada o completada).',
          422,
        );
      }
      if (existing.status !== 'ADMIN_BLOCK' && existing.endsAt <= now) {
        throw new DomainError('RESERVATION_ALREADY_PAST', 'No se puede cancelar una reserva que ya ocurrió.', 422);
      }

      const actorIsAdmin =
        ctx.actorType === 'STAFF' && (ctx.role === 'ADMIN' || ctx.role === 'SUPERADMIN');

      // Spec 006b: Per-area cancellation policy resolved via packages/rules
      let outsidePolicy = false;
      let cleaningFeeHandling = 'NON_REFUNDABLE';
      let lateFeeCents = 0;
      let feeWaived = false;
      const waiveReason = options?.waiveReason?.trim();

      if (existing.status !== 'ADMIN_BLOCK') {
        const settings = await tx.tenantSettings.findUnique({
          where: { tenantId: ctx.tenantId },
        });
        const ruleSettings: RuleTenantSettings = {
          depositRequiredCents: settings?.depositRequiredCents ?? 0,
          arrearsToleranceMonths: settings?.arrearsToleranceMonths ?? 0,
          extraGuestDeclaredCents: settings?.extraGuestDeclaredCents ?? 0,
          generalAdvanceHours: settings?.generalAdvanceHours ?? 24,
          shortNoticeAdvanceMinutes: settings?.shortNoticeAdvanceMinutes ?? 60,
          frequencyWeekStart: settings?.frequencyWeekStart ?? 'MONDAY',
          confirmWithCleaningCharge: settings?.confirmWithCleaningCharge ?? false,
          cancellationPolicy:
            (settings?.cancellationPolicy as RuleTenantSettings['cancellationPolicy']) ?? null,
          defaultReservationPolicy:
            (settings?.defaultReservationPolicy as AmenityReservationPolicy | null) ?? null,
          demoteOwnerWithLongTermTenant: settings?.demoteOwnerWithLongTermTenant ?? true,
        };
        const resolvedPolicies = existing.amenities.map((ra) =>
          resolveAmenityPolicy(ruleSettings, {
            id: ra.amenity.id,
            code: ra.amenity.code,
            name: ra.amenity.name,
            capacity: ra.amenity.capacity,
            maxDurationMinutes: ra.amenity.maxDurationMinutes,
            schedule: (ra.amenity.schedule as Record<string, RuleAmenityDaySchedule> | null) ?? null,
            frequency:
              (ra.amenity.frequency as { period: 'DAY' | 'WEEK' | 'MONTH'; max: number } | null) ??
              null,
            mode: ra.amenity.mode,
            advancePolicy: ra.amenity.advancePolicy,
            appliesGuestQuota: ra.amenity.appliesGuestQuota,
            requiresDeposit: ra.amenity.requiresDeposit,
            cleaningFeeCents: ra.amenity.cleaningFeeCents,
            reservationPolicy:
              (ra.amenity.reservationPolicy as AmenityReservationPolicy | null) ?? null,
          }),
        );
        const evalCancel = evaluateCancellation({
          now,
          reservationStartsAt: existing.startsAt,
          policies: resolvedPolicies,
          actorIsAdmin,
        });
        cleaningFeeHandling = evalCancel.refundPolicy;
        outsidePolicy = evalCancel.outsidePolicy;
        if (!evalCancel.ok) {
          throw new DomainError(
            'CANCELLATION_TOO_LATE',
            `Las reservas solo pueden cancelarse con al menos ${evalCancel.minHoursBefore} horas de anticipación.`,
            422,
            { minHoursBefore: evalCancel.minHoursBefore },
          );
        }
        lateFeeCents = evalCancel.lateFeeCents;
        if (lateFeeCents > 0 && options?.waiveFee) {
          if (!actorIsAdmin) {
            throw new DomainError(
              'FORBIDDEN_WAIVE_FEE',
              'Solo un Administrador o SuperAdmin puede condonar el cargo por cancelación tardía.',
              403,
            );
          }
          if (!waiveReason) {
            throw new DomainError(
              'WAIVE_REASON_REQUIRED',
              'Debes indicar un motivo obligatorio para condonar el cargo por cancelación tardía.',
              422,
            );
          }
          feeWaived = true;
          lateFeeCents = 0;
        }
      }

      // Atomic transition: concurrent cancellations cannot both apply.
      const claimed = await tx.reservation.updateMany({
        where: { id: reservationId, tenantId: ctx.tenantId, status: existing.status },
        data: { status: 'CANCELLED', cancellationReason: reason.trim() },
      });
      if (claimed.count !== 1) {
        throw new DomainError('RESERVATION_NOT_CANCELLABLE', 'La reserva cambió de estado; recarga e intenta de nuevo.', 409);
      }
      const updated = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
      if (existing.unitId) {
        // Extra guests never happened: reverse the pending charge.
        await syncExtraGuestCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId,
          targetCents: 0,
          now,
        });
        await reverseUnpaidCleaningCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId,
          now,
          cleaningFeeHandling,
        });
        await syncRentalFeeCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId,
          targetCents: 0,
          allowDecrease: cleaningFeeHandling !== 'NON_REFUNDABLE',
          now,
        });
        if (lateFeeCents > 0) {
          await postCancellationFeeCharge(tx, {
            tenantId: ctx.tenantId,
            unitId: existing.unitId,
            reservationId,
            feeCents: lateFeeCents,
            now,
          });
        }
      }

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_CANCELLED',
          entity: 'Reservation',
          entityId: reservationId,
          channel: ctx.channel,
          before: { status: existing.status },
          after: {
            status: 'CANCELLED',
            reason: reason.trim(),
            ...(outsidePolicy ? { outsidePolicy: true } : {}),
            ...(lateFeeCents > 0 ? { lateFeeCents } : {}),
            ...(feeWaived ? { lateFeeWaived: true, waiveReason } : {}),
          },
        },
      });

      if (this.accessService) {
        await this.accessService.revokeCredentialsForReservationInTx(tx, ctx, reservationId, now);
      }

      return updated;
    });
  }

  async approve(ctx: TenantContext, reservationId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.reservation.findFirst({
        where: { id: reservationId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
      }
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new DomainError(
          'RESERVATION_NOT_PENDING_APPROVAL',
          'Solo se pueden aprobar reservas en estado pendiente de aprobación.',
          422,
        );
      }
      if (existing.endsAt.getTime() <= now.getTime()) {
        throw new DomainError(
          'RESERVATION_ALREADY_ENDED',
          'No se puede aprobar una reserva cuyo horario ya finalizó.',
          422,
        );
      }
      const updated = await tx.reservation.update({
        where: { id: reservationId },
        data: { status: 'CONFIRMED', holdExpiresAt: null },
        include: { amenities: true, attendees: true },
      });
      if (existing.unitId) {
        await ensureCleaningCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId: existing.id,
          cleaningCents: chargeCents(existing.charges, 'CLEANING'),
          now,
        });
        await syncRentalFeeCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId: existing.id,
          targetCents: chargeCents(existing.charges, 'RENTAL_FEE'),
          now,
        });
      }
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_APPROVED',
          entity: 'Reservation',
          entityId: reservationId,
          channel: ctx.channel,
          before: { status: existing.status },
          after: { status: 'CONFIRMED' },
        },
      });
      if (this.accessService) {
        await this.accessService.issueCredentialForReservationInTx(tx, ctx, reservationId, now);
      }
      return updated;
    });
  }

  async reject(ctx: TenantContext, reservationId: string, reason: string, now: Date = new Date()) {
    if (!reason.trim()) {
      throw new DomainError('REJECTION_REASON_REQUIRED', 'Debes indicar un motivo de rechazo.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.reservation.findFirst({
        where: { id: reservationId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
      }
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new DomainError(
          'RESERVATION_NOT_PENDING_APPROVAL',
          'Solo se pueden rechazar reservas en estado pendiente de aprobación.',
          422,
        );
      }
      const updated = await tx.reservation.update({
        where: { id: reservationId },
        data: { status: 'CANCELLED', cancellationReason: reason.trim() },
      });
      if (existing.unitId) {
        await syncExtraGuestCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId,
          targetCents: 0,
          now,
        });
      }
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_REJECTED',
          entity: 'Reservation',
          entityId: reservationId,
          channel: ctx.channel,
          before: { status: existing.status },
          after: { status: 'CANCELLED', reason: reason.trim() },
        },
      });
      return updated;
    });
  }

  async update(
    ctx: TenantContext,
    reservationId: string,
    input: UpdateReservationInput,
    now: Date = new Date(),
  ) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.reservation.findFirst({
        where: { id: reservationId, tenantId: ctx.tenantId },
        include: { amenities: { include: { amenity: true } } },
      });
      if (!existing) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
      }
      if (!['CONFIRMED', 'PENDING_PAYMENT', 'PENDING_APPROVAL', 'IN_REVIEW'].includes(existing.status)) {
        throw new DomainError(
          'RESERVATION_NOT_EDITABLE',
          'Solo se pueden editar reservas confirmadas, pendientes de aprobación o pendientes de pago.',
          422,
        );
      }
      if (!existing.unitId || !existing.personId) {
        throw new DomainError(
          'ADMIN_BLOCK_NOT_EDITABLE',
          'Los bloqueos administrativos no se editan desde este formulario.',
          422,
        );
      }

      const actorIsAdmin =
        ctx.actorType === 'STAFF' && (ctx.role === 'ADMIN' || ctx.role === 'SUPERADMIN');
      const settingsForModify = await tx.tenantSettings.findUnique({
        where: { tenantId: ctx.tenantId },
      });
      const ruleSettingsForModify: RuleTenantSettings = {
        depositRequiredCents: settingsForModify?.depositRequiredCents ?? 0,
        arrearsToleranceMonths: settingsForModify?.arrearsToleranceMonths ?? 0,
        extraGuestDeclaredCents: settingsForModify?.extraGuestDeclaredCents ?? 0,
        generalAdvanceHours: settingsForModify?.generalAdvanceHours ?? 24,
        shortNoticeAdvanceMinutes: settingsForModify?.shortNoticeAdvanceMinutes ?? 60,
        frequencyWeekStart: settingsForModify?.frequencyWeekStart ?? 'MONDAY',
        confirmWithCleaningCharge: settingsForModify?.confirmWithCleaningCharge ?? false,
        cancellationPolicy:
          (settingsForModify?.cancellationPolicy as RuleTenantSettings['cancellationPolicy']) ??
          null,
        defaultReservationPolicy:
          (settingsForModify?.defaultReservationPolicy as AmenityReservationPolicy | null) ?? null,
        demoteOwnerWithLongTermTenant: settingsForModify?.demoteOwnerWithLongTermTenant ?? true,
      };
      const existingPolicies = existing.amenities.map((ra) =>
        resolveAmenityPolicy(ruleSettingsForModify, {
          id: ra.amenity.id,
          code: ra.amenity.code,
          name: ra.amenity.name,
          capacity: ra.amenity.capacity,
          maxDurationMinutes: ra.amenity.maxDurationMinutes,
          schedule: (ra.amenity.schedule as Record<string, RuleAmenityDaySchedule> | null) ?? null,
          frequency:
            (ra.amenity.frequency as { period: 'DAY' | 'WEEK' | 'MONTH'; max: number } | null) ??
            null,
          mode: ra.amenity.mode,
          advancePolicy: ra.amenity.advancePolicy,
          appliesGuestQuota: ra.amenity.appliesGuestQuota,
          requiresDeposit: ra.amenity.requiresDeposit,
          cleaningFeeCents: ra.amenity.cleaningFeeCents,
          reservationPolicy:
            (ra.amenity.reservationPolicy as AmenityReservationPolicy | null) ?? null,
        }),
      );
      const modEval = evaluateModification({
        now,
        reservationStartsAt: existing.startsAt,
        changeCount: existing.changeCount,
        policies: existingPolicies,
        actorIsAdmin,
      });
      if (!modEval.ok && modEval.code) {
        throw new DomainError(modEval.code, REJECTION_MESSAGES_ES[modEval.code], 422, {
          minHoursBefore: modEval.minHoursBefore,
          maxChangesPerReservation: modEval.maxChangesPerReservation,
          changeCount: existing.changeCount,
        });
      }

      const tenant = await tx.tenant.findUnique({ where: { id: ctx.tenantId } });
      const dayKey = getLocalDateParts(
        new Date(input.startsAt),
        tenant?.timezone ?? 'America/Guayaquil',
      ).dayKey;
      const sortedAmenityIds = Array.from(new Set(input.amenityIds)).sort();
      const lockAmenityIds = Array.from(
        new Set([...existing.amenities.map((a) => a.amenityId), ...sortedAmenityIds]),
      ).sort();
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:unit:${existing.unitId}`}))`;
      const dayKeys = Array.from(
        new Set([
          ...touchedDayKeys(input.startsAt, input.endsAt, tenant?.timezone ?? 'America/Guayaquil', dayKey),
          ...touchedDayKeys(
            existing.startsAt.toISOString(),
            existing.endsAt.toISOString(),
            tenant?.timezone ?? 'America/Guayaquil',
          ),
        ]),
      ).sort();
      for (const amenityId of lockAmenityIds) {
        for (const dk of dayKeys) {
          const lockKey = `${ctx.tenantId}:${amenityId}:${dk}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        }
      }

      const evalInput = await this.buildEvaluationInput(
        tx,
        ctx,
        {
          unitId: existing.unitId,
          personId: existing.personId,
          amenityIds: sortedAmenityIds,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          declaredAttendees: input.declaredAttendees,
          excludeReservationId: existing.id,
        },
        now,
      );
      const result = evaluateReservation(evalInput);
      if (!result.ok) {
        throw new DomainError(
          result.code,
          REJECTION_MESSAGES_ES[result.code],
          result.code === 'SLOT_TAKEN' ? 409 : 422,
          result.details,
        );
      }

      // Recompute status: adding a paid cleaning/rental area or approval-required area
      // to an active booking must not skip payment or approval rules.
      let nextStatus = existing.status;
      let nextHoldExpiresAt = existing.holdExpiresAt;
      if (result.initialStatus === 'PENDING_APPROVAL' && existing.status !== 'PENDING_APPROVAL') {
        nextStatus = 'PENDING_APPROVAL';
        nextHoldExpiresAt = null;
      } else if (existing.status === 'CONFIRMED' && result.initialStatus === 'PENDING_PAYMENT') {
        const paid = await tx.paymentProof.aggregate({
          where: { tenantId: ctx.tenantId, reservationId: existing.id, status: 'APPROVED' },
          _sum: { amountCents: true },
        });
        const upfrontDue = result.charges
          .filter((c) => c.type === 'CLEANING' || c.type === 'RENTAL_FEE')
          .reduce((sum, c) => sum + c.amountCents, 0);
        if ((paid._sum.amountCents ?? 0) < upfrontDue) {
          const settings = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } });
          nextStatus = 'PENDING_PAYMENT';
          nextHoldExpiresAt = new Date(now.getTime() + (settings?.paymentProofDeadlineMinutes ?? 240) * 60_000);
        }
      } else if (existing.status === 'PENDING_PAYMENT' && result.initialStatus === 'CONFIRMED') {
        nextStatus = 'CONFIRMED';
        nextHoldExpiresAt = null;
      }

      await tx.reservationAmenity.deleteMany({
        where: { reservationId: existing.id, tenantId: ctx.tenantId },
      });

      const updated = await tx.reservation.update({
        where: { id: existing.id },
        data: {
          status: nextStatus,
          holdExpiresAt: nextHoldExpiresAt,
          startsAt: new Date(input.startsAt),
          endsAt: new Date(input.endsAt),
          declaredAttendees: input.declaredAttendees,
          totalCents: result.totalCents,
          charges: result.charges as unknown as Prisma.InputJsonValue,
          changeCount: { increment: 1 },
          amenities: {
            create: sortedAmenityIds.map((amenityId) => ({
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              amenityId,
            })),
          },
        },
        include: { amenities: true, attendees: true },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_UPDATED',
          entity: 'Reservation',
          entityId: updated.id,
          channel: ctx.channel,
          before: {
            startsAt: existing.startsAt.toISOString(),
            endsAt: existing.endsAt.toISOString(),
            declaredAttendees: existing.declaredAttendees,
            amenityIds: existing.amenities.map((a) => a.amenityId),
            status: existing.status,
            totalCents: existing.totalCents,
          },
          after: {
            startsAt: updated.startsAt.toISOString(),
            endsAt: updated.endsAt.toISOString(),
            declaredAttendees: updated.declaredAttendees,
            amenityIds: sortedAmenityIds,
            status: updated.status,
            totalCents: updated.totalCents,
          },
        },
      });

      await syncExtraGuestCharge(tx, {
        tenantId: ctx.tenantId,
        unitId: existing.unitId,
        reservationId: existing.id,
        targetCents: chargeCents(result.charges, 'EXTRA_GUEST'),
        now,
      });
      if (updated.status === 'CONFIRMED') {
        const nextCleaningCents = chargeCents(result.charges, 'CLEANING');
        if (nextCleaningCents > 0) {
          await ensureCleaningCharge(tx, {
            tenantId: ctx.tenantId,
            unitId: existing.unitId,
            reservationId: existing.id,
            cleaningCents: nextCleaningCents,
            now,
          });
        } else {
          await reverseUnpaidCleaningCharge(tx, {
            tenantId: ctx.tenantId,
            unitId: existing.unitId,
            reservationId: existing.id,
            now,
          });
        }
        await syncRentalFeeCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: existing.unitId,
          reservationId: existing.id,
          targetCents: chargeCents(result.charges, 'RENTAL_FEE'),
          allowDecrease: modEval.priceDecreasePolicy === 'CREDIT',
          now,
        });
      }

      if (this.accessService) {
        if (updated.status === 'CONFIRMED') {
          await this.accessService.syncUpdatedReservationCredentialInTx(tx, ctx, updated.id, now);
        } else if (existing.status === 'CONFIRMED') {
          // Back to PENDING_PAYMENT: the QR must stop opening doors until the cleaning is paid.
          await this.accessService.revokeCredentialsForReservationInTx(tx, ctx, updated.id, now);
        }
      }

      return updated;
    }).catch(rethrowSlotConflict);
  }

  async expirePendingReservations(ctx: TenantContext, now: Date = new Date()): Promise<number> {
    return this.prisma.withTenant(ctx, async (tx) => {
      const expiring = await tx.reservation.findMany({
        where: { tenantId: ctx.tenantId, status: 'PENDING_PAYMENT', holdExpiresAt: { lte: now } },
        select: { id: true, unitId: true },
      });
      if (expiring.length === 0) return 0;
      const ids = expiring.map((r) => r.id);
      const result = await tx.reservation.updateMany({
        where: {
          id: { in: ids },
          tenantId: ctx.tenantId,
          status: 'PENDING_PAYMENT',
          holdExpiresAt: { lte: now },
        },
        data: { status: 'EXPIRED' },
      });
      for (const r of expiring) {
        if (r.unitId) {
          await syncExtraGuestCharge(tx, { tenantId: ctx.tenantId, unitId: r.unitId, reservationId: r.id, targetCents: 0, now });
        }
      }
      await tx.auditLog.createMany({
        data: ids.map((id) => ({
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'RESERVATION_EXPIRED',
          entity: 'Reservation',
          entityId: id,
          channel: ctx.channel,
          before: { status: 'PENDING_PAYMENT' },
          after: { status: 'EXPIRED' },
        })),
      });
      return result.count;
    });
  }

  /** Expires unpaid holds across every tenant (scheduled job). */
  async expirePendingReservationsAllTenants(now: Date = new Date()): Promise<number> {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    let total = 0;
    for (const t of tenants) {
      total += await this.expirePendingReservations(
        { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' },
        now,
      );
    }
    return total;
  }

  /**
   * Ends access for a person in a unit (occupancy removed or expired). Runs in the caller's
   * transaction; see occupancy-release.ts.
   */
  async releaseOccupancyInTx(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    params: { personId: string; unitId: string; reason: string; now: Date },
  ) {
    return releaseOccupancyInTx(
      tx,
      ctx,
      {
        revokeCredentials: (t, c, reservationId, now) =>
          this.accessService
            ? this.accessService.revokeCredentialsForReservationInTx(t, c, reservationId, now)
            : Promise.resolve(0),
      },
      params,
    );
  }

  /**
   * Scheduled sweep: occupancies whose validTo has passed end access for that person in that unit,
   * unless the person still holds another active occupancy there. Returns cancelled reservations.
   */
  async releaseEndedOccupanciesAllTenants(now: Date = new Date()): Promise<number> {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    let total = 0;
    for (const t of tenants) {
      const ctx: TenantContext = { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' };
      total += await this.prisma.withTenant(ctx, async (tx) => {
        const ended = await tx.occupancy.findMany({
          where: { tenantId: t.id, validTo: { lte: now } },
          select: { personId: true, unitId: true },
        });
        const seen = new Set<string>();
        let cancelled = 0;
        for (const o of ended) {
          const key = `${o.personId}:${o.unitId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const stillOccupies = await tx.occupancy.count({
            where: {
              tenantId: t.id,
              personId: o.personId,
              unitId: o.unitId,
              OR: [{ validTo: null }, { validTo: { gt: now } }],
            },
          });
          if (stillOccupies > 0) continue;
          const result = await this.releaseOccupancyInTx(tx, ctx, {
            personId: o.personId,
            unitId: o.unitId,
            reason: 'Ocupación finalizada',
            now,
          });
          cancelled += result.cancelled;
        }
        return cancelled;
      });
    }
    return total;
  }
}
