import { Inject, Injectable, Logger } from '@nestjs/common';
import { DomainError, generateUuidV7, maskNationalId, type TenantContext } from '@mouvai/domain';
import { calculateParkingOvertime } from '@mouvai/rules';
import QRCode from 'qrcode';
import { computeParkingLiveStatus } from './parking-live.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { assertReservationInTenant, assertUnitInTenant } from '../../common/prisma/tenant-refs.js';
import {
  buildVisitPassUrl,
  encodeVisitQrPayload,
  signVisitPassToken,
  verifyVisitPassToken,
} from '../access/pass-token.js';

const VISIT_PASS_VALIDITY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EARLY_ENTRY_MINUTES = 60;
const DEFAULT_MAX_BILLED_HOURS = 24;
const DEFAULT_STALE_EXIT_HOURS = 12;
const DEFAULT_RETENTION_DAYS = 90;
const ANONYMIZED_NAME = 'Visitante anonimizado';

export type VisitStatus = 'PENDING' | 'TOO_EARLY' | 'CHECKED_IN' | 'CHECKED_OUT' | 'EXPIRED' | 'CANCELLED';

/** Tx-like client (the tenant-scoped Prisma transaction). */
type Tx = Parameters<Parameters<PrismaService['withTenant']>[1]>[0];

class BlacklistedVisitorError extends DomainError {
  constructor(
    public readonly entryId: string,
    public readonly visitId: string | null,
  ) {
    super('VISITOR_BLACKLISTED', 'Visitante no autorizado. Comunícate con administración.', 403);
  }
}

/** Pure: lifecycle of a visit at `now` (V1/V3/V5). `validFrom = expectedAt - earlyMarginMs`. */
export function resolveVisitLifecycle(
  visit: { checkInAt: Date | null; checkOutAt: Date | null; expectedAt: Date; cancelledAt?: Date | null },
  now: Date,
  earlyMarginMs: number = DEFAULT_EARLY_ENTRY_MINUTES * 60_000,
): { status: VisitStatus; validFrom: Date; validUntil: Date } {
  const validUntil = computeVisitValidUntil(visit.expectedAt);
  const validFrom = new Date(visit.expectedAt.getTime() - earlyMarginMs);
  if (visit.cancelledAt) return { status: 'CANCELLED', validFrom, validUntil };
  if (visit.checkOutAt) return { status: 'CHECKED_OUT', validFrom, validUntil };
  if (visit.checkInAt) return { status: 'CHECKED_IN', validFrom, validUntil };
  if (now > validUntil) return { status: 'EXPIRED', validFrom, validUntil };
  if (now < validFrom) return { status: 'TOO_EARLY', validFrom, validUntil };
  return { status: 'PENDING', validFrom, validUntil };
}

export interface RegisterVisitInput {
  hostUnitId: string;
  visitorName: string;
  nationalId: string;
  plate?: string;
  needsParking: boolean;
  expectedAt: string;
}

export interface CheckInOptions {
  /** V2: admit without assigning a parking spot. */
  skipParking?: boolean;
  /** V3: ADMIN/SUPERADMIN may admit outside the validity window; a reason is mandatory. */
  overrideReason?: string;
  /** V8: where the check-in came from. */
  source?: 'QR' | 'MANUAL' | 'REGISTER_AND_CHECK_IN';
}

function computeVisitValidUntil(expectedAt: Date): Date {
  return new Date(expectedAt.getTime() + VISIT_PASS_VALIDITY_MS);
}

export type VisitQrStatus =
  | 'VALID_PENDING'
  | 'CHECKED_IN_NOW'
  | 'ALREADY_CHECKED_IN'
  | 'ALREADY_CHECKED_OUT'
  | 'EXPIRED'
  | 'TOO_EARLY'
  | 'CANCELLED'
  | 'BLACKLISTED'
  | 'INVALID';

export interface VisitQrVerificationResult {
  kind: 'VISIT';
  valid: boolean;
  status: VisitQrStatus;
  message: string;
  visitId: string | null;
  visitorName: string | null;
  nationalId: string | null;
  unitNumber: string | null;
  plate: string | null;
  needsParking: boolean;
  parkingSpot: number | null;
  expectedAt: string | null;
  validUntil: string | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  checkInError?: string;
  /** V4: a pass that was already used is not shown as a green success. */
  warning?: 'DUPLICATE_SCAN' | null;
  /** V3: start of the validity window (ISO). */
  validFrom?: string | null;
}

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FieldEncryptionService) private readonly encryption: FieldEncryptionService,
  ) {}

  /**
   * Latest visits. Visits currently parked (checked in, spot assigned, not checked out) include
   * `parking`: live minutes parked, free window, overtime so far and an alert flag (ParkingConfig).
   */
  async list(ctx: TenantContext, search?: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
      const visits = await tx.visit.findMany({
        where: {
          tenantId: ctx.tenantId,
          ...(search
            ? {
                OR: [
                  { visitorName: { contains: search, mode: 'insensitive' } },
                  { plate: { contains: search, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        orderBy: { expectedAt: 'desc' },
        take: 100,
      });
      const staleMs = (config?.staleExitHours ?? DEFAULT_STALE_EXIT_HOURS) * 3_600_000;
      return visits.map((v) => ({
        id: v.id,
        hostUnitId: v.hostUnitId,
        visitorName: v.visitorName,
        nationalId: v.nationalIdMask,
        plate: v.plate,
        needsParking: v.needsParking,
        parkingSpot: v.parkingSpot,
        expectedAt: v.expectedAt,
        checkInAt: v.checkInAt,
        checkOutAt: v.checkOutAt,
        overtimeCents: v.overtimeCents,
        cancelledAt: v.cancelledAt,
        /** V1: still inside after `staleExitHours` ("salida vencida"). */
        exitOverdue: Boolean(v.checkInAt && !v.checkOutAt && now.getTime() - v.checkInAt.getTime() > staleMs),
        parking:
          config && v.parkingSpot !== null && v.checkInAt && !v.checkOutAt
            ? computeParkingLiveStatus(v.checkInAt, now, config)
            : null,
      }));
    });
  }

  /** V1: visits currently inside, oldest first, flagged when the exit is overdue. */
  async listOpen(ctx: TenantContext, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
      const staleHours = config?.staleExitHours ?? DEFAULT_STALE_EXIT_HOURS;
      const open = await tx.visit.findMany({
        where: { tenantId: ctx.tenantId, checkInAt: { not: null }, checkOutAt: null },
        orderBy: { checkInAt: 'asc' },
        take: 200,
      });
      const rows = open.map((v) => {
        const hoursInside = Math.floor((now.getTime() - (v.checkInAt as Date).getTime()) / 3_600_000);
        return {
          id: v.id,
          hostUnitId: v.hostUnitId,
          visitorName: v.visitorName,
          nationalId: v.nationalIdMask,
          plate: v.plate,
          parkingSpot: v.parkingSpot,
          checkInAt: v.checkInAt,
          hoursInside,
          exitOverdue: hoursInside >= staleHours,
        };
      });
      return { staleExitHours: staleHours, total: rows.length, overdue: rows.filter((r) => r.exitOverdue).length, visits: rows };
    });
  }

  async getParkingStatus(ctx: TenantContext, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
      const activeVisits = await tx.visit.findMany({
        where: {
          tenantId: ctx.tenantId,
          parkingSpot: { not: null },
          checkInAt: { not: null },
          checkOutAt: null,
        },
        orderBy: { parkingSpot: 'asc' },
      });

      const totalSpots = config?.spots ?? 0;
      const spots = Array.from({ length: totalSpots }, (_, idx) => {
        const spotNumber = idx + 1;
        const occupant = activeVisits.find((v) => v.parkingSpot === spotNumber);
        return {
          spot: spotNumber,
          occupied: Boolean(occupant),
          visitId: occupant?.id ?? null,
          visitorName: occupant?.visitorName ?? null,
          plate: occupant?.plate ?? null,
          checkInAt: occupant?.checkInAt ?? null,
          parking:
            config && occupant?.checkInAt ? computeParkingLiveStatus(occupant.checkInAt, now, config) : null,
        };
      });

      // No hardcoded fallbacks: a building without parking configuration reports nulls.
      return {
        configured: Boolean(config),
        totalSpots,
        freeMinutes: config?.freeMinutes ?? null,
        overtimeFeeCentsPerHour: config?.overtimeFeeCentsPerHour ?? null,
        alertMarginMinutes: config?.alertMarginMinutes ?? null,
        spots,
      };
    });
  }

  async registerVisit(ctx: TenantContext, input: RegisterVisitInput) {
    try {
      return await this.prisma.withTenant(ctx, (tx) => this.registerVisitTx(tx, ctx, input));
    } catch (err) {
      await this.auditBlocked(ctx, err);
      throw err;
    }
  }

  /**
   * V7: one transaction for "registrar e ingresar". If the check-in is refused (blacklist, parking
   * full, ...) nothing is left behind, so the guard can retry without creating duplicates.
   */
  async registerAndCheckIn(
    ctx: TenantContext,
    input: RegisterVisitInput & { parkingSpot?: number; skipParking?: boolean },
    now: Date = new Date(),
  ) {
    const { parkingSpot, skipParking, ...visitInput } = input;
    try {
      return await this.prisma.withTenant(ctx, async (tx) => {
        const hash = this.encryption.hashNationalId(visitInput.nationalId.trim());
        const inside = await tx.visit.findFirst({
          where: {
            tenantId: ctx.tenantId,
            nationalIdHash: hash,
            checkInAt: { not: null },
            checkOutAt: null,
            cancelledAt: null,
          },
          select: { id: true },
        });
        if (inside) {
          throw new DomainError('VISIT_ALREADY_INSIDE', 'Esta persona ya tiene una visita activa dentro del edificio.', 409);
        }
        const created = await this.registerVisitTx(tx, ctx, { ...visitInput, expectedAt: visitInput.expectedAt }, now);
        const checkedIn = await this.checkInTx(tx, ctx, created.id, parkingSpot, now, {
          ...(skipParking !== undefined ? { skipParking } : {}),
          source: 'REGISTER_AND_CHECK_IN',
        });
        return { ...checkedIn, passToken: created.passToken, passUrl: created.passUrl };
      });
    } catch (err) {
      await this.auditBlocked(ctx, err);
      throw err;
    }
  }

  private async registerVisitTx(tx: Tx, ctx: TenantContext, input: RegisterVisitInput, now: Date = new Date()) {
    const cleanId = input.nationalId.trim();
    const hash = this.encryption.hashNationalId(cleanId);
    await assertUnitInTenant(tx, ctx.tenantId, input.hostUnitId);
    const blocked = await tx.visitorBlacklist.findFirst({
      where: { tenantId: ctx.tenantId, nationalIdHash: hash },
      select: { id: true },
    });
    if (blocked) throw new BlacklistedVisitorError(blocked.id, null);
    const created = await tx.visit.create({
      data: {
        id: generateUuidV7(),
        tenantId: ctx.tenantId,
        hostUnitId: input.hostUnitId,
        visitorName: input.visitorName.trim(),
        nationalIdEnc: this.encryption.encrypt(cleanId),
        nationalIdMask: maskNationalId(cleanId),
        nationalIdHash: hash,
        plate: input.plate?.trim().toUpperCase(),
        needsParking: input.needsParking,
        expectedAt: new Date(input.expectedAt),
        registeredBy: ctx.actorId,
      },
    });
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(now.getTime()),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action: 'VISIT_REGISTERED',
        entity: 'Visit',
        entityId: created.id,
        channel: ctx.channel,
        after: { hostUnitId: created.hostUnitId, needsParking: created.needsParking },
      },
    });
    const validUntil = computeVisitValidUntil(created.expectedAt);
    const passToken = signVisitPassToken({
      vid: created.id,
      tid: ctx.tenantId,
      exp: Math.floor(validUntil.getTime() / 1000),
    });
    const passUrl = buildVisitPassUrl(passToken);
    return { ...this.sanitizeVisit(created), passToken, passUrl };
  }

  /** The blacklist refusal rolls the transaction back, so its audit trail is written afterwards. */
  private async auditBlocked(ctx: TenantContext, err: unknown): Promise<void> {
    if (!(err instanceof BlacklistedVisitorError)) return;
    try {
      await this.prisma.withTenant(ctx, (tx) =>
        tx.auditLog.create({
          data: {
            id: generateUuidV7(),
            tenantId: ctx.tenantId,
            actorType: ctx.actorType,
            actorId: ctx.actorId,
            action: 'VISIT_BLOCKED_BLACKLIST',
            entity: 'VisitorBlacklist',
            entityId: err.entryId,
            channel: ctx.channel,
            after: { visitId: err.visitId },
          },
        }),
      );
    } catch (auditErr) {
      this.logger.error(JSON.stringify({ event: 'visit.blocked_audit_failed', message: String(auditErr) }));
    }
  }

  private async earlyMarginMs(tx: Tx, tenantId: string): Promise<number> {
    const settings = await tx.tenantSettings.findUnique({
      where: { tenantId },
      select: { visitEarlyEntryMinutes: true },
    });
    return (settings?.visitEarlyEntryMinutes ?? DEFAULT_EARLY_ENTRY_MINUTES) * 60_000;
  }

  async getVisitPass(ctx: TenantContext, visitId: string, now: Date = new Date()) {
    const data = await this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, visit] = await Promise.all([
        tx.tenant.findUniqueOrThrow({
          where: { id: ctx.tenantId },
          select: { name: true, logoUrl: true, timezone: true },
        }),
        tx.visit.findFirst({ where: { id: visitId, tenantId: ctx.tenantId } }),
      ]);
      if (!visit) {
        throw new DomainError('VISIT_NOT_FOUND', 'Visita no encontrada.', 404);
      }
      const unit = await tx.unit.findFirst({
        where: { id: visit.hostUnitId, tenantId: ctx.tenantId },
        select: { number: true },
      });
      return { tenant, visit, unit, marginMs: await this.earlyMarginMs(tx, ctx.tenantId) };
    });

    const { status, validUntil } = resolveVisitLifecycle(data.visit, now, data.marginMs);
    const passToken = signVisitPassToken({
      vid: data.visit.id,
      tid: ctx.tenantId,
      exp: Math.floor(validUntil.getTime() / 1000),
    });
    const passUrl = buildVisitPassUrl(passToken);
    const qrPayload = encodeVisitQrPayload(passToken);
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 360,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    const tz = data.tenant.timezone || 'America/Guayaquil';
    const dateText = data.visit.expectedAt.toLocaleDateString('es-EC', {
      timeZone: tz,
      weekday: 'long',
      day: '2-digit',
      month: 'long',
    });
    const timeText = data.visit.expectedAt.toLocaleTimeString('es-EC', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const whatsappMessage = [
      `🎟️ *Pase digital de visita — ${data.tenant.name}*`,
      `👤 Visitante: ${data.visit.visitorName}`,
      data.unit ? `🏠 Unidad: ${data.unit.number}` : null,
      `📅 ${dateText} · ${timeText}`,
      data.visit.plate ? `🚗 Placa: ${data.visit.plate}` : null,
      `Presenta este enlace con tu QR en garita para ingresar:`,
      passUrl,
    ]
      .filter(Boolean)
      .join('\n');

    return {
      visitId: data.visit.id,
      tenantName: data.tenant.name,
      tenantLogoUrl: data.tenant.logoUrl,
      timezone: tz,
      unitNumber: data.unit?.number ?? null,
      visitorName: data.visit.visitorName,
      nationalId: data.visit.nationalIdMask,
      plate: data.visit.plate,
      needsParking: data.visit.needsParking,
      parkingSpot: data.visit.parkingSpot,
      expectedAt: data.visit.expectedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      checkInAt: data.visit.checkInAt?.toISOString() ?? null,
      checkOutAt: data.visit.checkOutAt?.toISOString() ?? null,
      status,
      qrDataUrl,
      passToken,
      passUrl,
      whatsappMessage,
      whatsappUrl: `https://wa.me/?text=${encodeURIComponent(whatsappMessage)}`,
    };
  }

  async getPublicVisitPass(token: string, now: Date = new Date()) {
    const payload = verifyVisitPassToken(token, now.getTime(), { allowExpired: true });
    if (!payload) {
      throw new DomainError('INVALID_PASS_TOKEN', 'El enlace del pase de visita es inválido.', 401);
    }

    const ctx: TenantContext = {
      tenantId: payload.tid,
      actorType: 'SYSTEM',
      actorId: 'public-visit-pass',
      channel: 'DASHBOARD',
    };

    const data = await this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, visit] = await Promise.all([
        tx.tenant.findUnique({
          where: { id: payload.tid },
          select: { name: true, logoUrl: true, timezone: true },
        }),
        tx.visit.findFirst({ where: { id: payload.vid, tenantId: payload.tid } }),
      ]);
      if (!tenant || !visit) {
        throw new DomainError('VISIT_NOT_FOUND', 'Pase de visita no encontrado.', 404);
      }
      const unit = await tx.unit.findFirst({
        where: { id: visit.hostUnitId, tenantId: payload.tid },
        select: { number: true },
      });
      return { tenant, visit, unit, marginMs: await this.earlyMarginMs(tx, payload.tid) };
    });

    const { status, validUntil } = resolveVisitLifecycle(data.visit, now, data.marginMs);
    // V5/G12: personal data and the QR only while the pass can still be used.
    const isUsable = status === 'PENDING' || status === 'TOO_EARLY' || status === 'CHECKED_IN';
    const qrDataUrl = isUsable
      ? await QRCode.toDataURL(encodeVisitQrPayload(token), {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 380,
          color: { dark: '#111827', light: '#FFFFFF' },
        })
      : null;

    return {
      tenantName: data.tenant.name,
      tenantLogoUrl: data.tenant.logoUrl,
      timezone: data.tenant.timezone || 'America/Guayaquil',
      unitNumber: isUsable ? (data.unit?.number ?? null) : null,
      // G12/V5: PII solo mientras el pase siga vigente; en estados terminales se oculta.
      visitorName: isUsable ? data.visit.visitorName : null,
      nationalId: isUsable ? data.visit.nationalIdMask : null,
      plate: isUsable ? data.visit.plate : null,
      needsParking: isUsable ? data.visit.needsParking : false,
      parkingSpot: isUsable ? data.visit.parkingSpot : null,
      expectedAt: data.visit.expectedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      checkInAt: data.visit.checkInAt?.toISOString() ?? null,
      checkOutAt: data.visit.checkOutAt?.toISOString() ?? null,
      status,
      isExpired: status === 'EXPIRED',
      isCancelled: status === 'CANCELLED',
      qrDataUrl,
    };
  }

  async verifyVisitQr(
    ctx: TenantContext,
    token: string,
    autoCheckIn: boolean = false,
    now: Date = new Date(),
  ): Promise<VisitQrVerificationResult> {
    const payload = verifyVisitPassToken(token, now.getTime(), { allowExpired: true });
    if (!payload || payload.tid !== ctx.tenantId) {
      return {
        kind: 'VISIT',
        valid: false,
        status: 'INVALID',
        message: 'Pase de visita inválido o perteneciente a otro edificio.',
        visitId: null,
        visitorName: null,
        nationalId: null,
        unitNumber: null,
        plate: null,
        needsParking: false,
        parkingSpot: null,
        expectedAt: null,
        validUntil: null,
        checkInAt: null,
        checkOutAt: null,
      };
    }

    const found = await this.prisma.withTenant(ctx, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: payload.vid, tenantId: ctx.tenantId } });
      if (!visit) return null;
      const unit = await tx.unit.findFirst({
        where: { id: visit.hostUnitId, tenantId: ctx.tenantId },
        select: { number: true },
      });
      const marginMs = await this.earlyMarginMs(tx, ctx.tenantId);
      const blocked = await this.findBlacklistEntry(tx, ctx.tenantId, visit);
      return { visit, unitNumber: unit?.number ?? null, marginMs, blockedId: blocked?.id ?? null };
    });

    if (!found) {
      return {
        kind: 'VISIT',
        valid: false,
        status: 'INVALID',
        message: 'La visita asociada a este pase no existe.',
        visitId: null,
        visitorName: null,
        nationalId: null,
        unitNumber: null,
        plate: null,
        needsParking: false,
        parkingSpot: null,
        expectedAt: null,
        validUntil: null,
        checkInAt: null,
        checkOutAt: null,
      };
    }

    const { visit, unitNumber, marginMs, blockedId } = found;
    const { status, validFrom, validUntil } = resolveVisitLifecycle(visit, now, marginMs);

    const base = {
      kind: 'VISIT' as const,
      visitId: visit.id,
      visitorName: visit.anonymizedAt ? null : visit.visitorName,
      nationalId: visit.anonymizedAt ? null : visit.nationalIdMask,
      unitNumber,
      plate: visit.plate,
      needsParking: visit.needsParking,
      parkingSpot: visit.parkingSpot,
      expectedAt: visit.expectedAt.toISOString(),
      validFrom: validFrom.toISOString(),
      validUntil: validUntil.toISOString(),
      checkInAt: visit.checkInAt?.toISOString() ?? null,
      checkOutAt: visit.checkOutAt?.toISOString() ?? null,
    };

    if (status === 'CANCELLED') {
      return { ...base, valid: false, status: 'CANCELLED', message: 'Esta visita fue cancelada.' };
    }

    if (status === 'CHECKED_OUT') {
      return {
        ...base,
        valid: false,
        status: 'ALREADY_CHECKED_OUT',
        message: 'Esta visita ya registró su salida del edificio.',
      };
    }

    if (status === 'CHECKED_IN') {
      // V4: a pass that was already used is a warning, never a green light.
      return {
        ...base,
        valid: false,
        warning: 'DUPLICATE_SCAN',
        status: 'ALREADY_CHECKED_IN',
        message: 'Pase ya utilizado: la visita ya ingresó y sigue dentro del edificio.',
      };
    }

    if (status === 'EXPIRED') {
      return {
        ...base,
        valid: false,
        status: 'EXPIRED',
        message: 'El pase de visita ha expirado.',
      };
    }

    if (blockedId) {
      return {
        ...base,
        valid: false,
        status: 'BLACKLISTED',
        message: 'Visitante no autorizado. Comunícate con administración.',
      };
    }

    if (status === 'TOO_EARLY') {
      return {
        ...base,
        valid: false,
        status: 'TOO_EARLY',
        message: 'El pase aún no está vigente. Un administrador puede autorizar el ingreso anticipado.',
      };
    }

    if (autoCheckIn) {
      try {
        const checkedIn = await this.checkIn(ctx, visit.id, undefined, now, { source: 'QR' });
        return {
          ...base,
          valid: true,
          status: 'CHECKED_IN_NOW',
          message: checkedIn.parkingSpot
            ? `Entrada registrada · Puesto de parqueadero #${checkedIn.parkingSpot} asignado.`
            : 'Entrada registrada correctamente.',
          parkingSpot: checkedIn.parkingSpot,
          checkInAt: checkedIn.checkInAt ? new Date(checkedIn.checkInAt).toISOString() : now.toISOString(),
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'No se pudo completar el check-in automático.';
        return {
          ...base,
          valid: true,
          status: 'VALID_PENDING',
          message: 'Pase válido, pero requiere ingreso manual.',
          checkInError: reason,
        };
      }
    }

    return {
      ...base,
      valid: true,
      status: 'VALID_PENDING',
      message: 'Pase de visita válido. Listo para registrar entrada.',
    };
  }

  /** V6: matches the visit's national id against the blacklist (legacy rows: hash from the ciphertext). */
  private async findBlacklistEntry(
    tx: Tx,
    tenantId: string,
    visit: { nationalIdHash?: string | null; nationalIdEnc?: string | null; anonymizedAt?: Date | null },
  ): Promise<{ id: string } | null> {
    if (visit.anonymizedAt) return null;
    let hash = visit.nationalIdHash ?? null;
    if (!hash && visit.nationalIdEnc) {
      try {
        hash = this.encryption.hashNationalId(this.encryption.decrypt(visit.nationalIdEnc));
      } catch {
        hash = null;
      }
    }
    if (!hash) return null;
    return tx.visitorBlacklist.findFirst({ where: { tenantId, nationalIdHash: hash }, select: { id: true } });
  }

  private sanitizeVisit<T extends { nationalIdEnc?: unknown; nationalIdMask: string }>(visit: T) {
    const { nationalIdEnc: _omitted, ...safe } = visit;
    return { ...safe, nationalId: visit.nationalIdMask };
  }

  async checkIn(
    ctx: TenantContext,
    visitId: string,
    parkingSpot?: number,
    now: Date = new Date(),
    options: CheckInOptions = {},
  ) {
    try {
      return await this.prisma.withTenant(ctx, (tx) => this.checkInTx(tx, ctx, visitId, parkingSpot, now, options));
    } catch (err) {
      await this.auditBlocked(ctx, err);
      throw err;
    }
  }

  private async checkInTx(
    tx: Tx,
    ctx: TenantContext,
    visitId: string,
    parkingSpot: number | undefined,
    now: Date,
    options: CheckInOptions,
  ) {
    const visit = await tx.visit.findFirst({ where: { id: visitId, tenantId: ctx.tenantId } });
    if (!visit) {
      throw new DomainError('VISIT_NOT_FOUND', 'Visita no encontrada.', 404);
    }
    if (visit.cancelledAt) {
      throw new DomainError('VISIT_CANCELLED', 'La visita fue cancelada.', 409);
    }
    if (visit.checkInAt) {
      // Re-check-in would reset the parking timer and dodge the overtime charge.
      throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya tiene entrada registrada.', 409);
    }

    const blocked = await this.findBlacklistEntry(tx, ctx.tenantId, visit);
    if (blocked) throw new BlacklistedVisitorError(blocked.id, visit.id);

    // V3: validity window. Only an admin, with a written reason, may admit outside of it.
    const marginMs = await this.earlyMarginMs(tx, ctx.tenantId);
    const { status } = resolveVisitLifecycle(visit, now, marginMs);
    let override: { reason: string; status: VisitStatus } | null = null;
    if (status === 'TOO_EARLY' || status === 'EXPIRED') {
      const reason = options.overrideReason?.trim();
      const isAdmin = ctx.role === 'ADMIN' || ctx.role === 'SUPERADMIN';
      if (!reason || !isAdmin) {
        throw new DomainError(
          status === 'TOO_EARLY' ? 'VISIT_TOO_EARLY' : 'VISIT_EXPIRED',
          status === 'TOO_EARLY'
            ? 'El pase aún no está vigente. Un administrador puede autorizar el ingreso anticipado.'
            : 'El pase de visita ha expirado. Un administrador puede autorizar el ingreso.',
          409,
          { requiresAdminOverride: true },
        );
      }
      if (reason.length < 5) {
        throw new DomainError('OVERRIDE_REASON_REQUIRED', 'Indica el motivo de la autorización (mínimo 5 caracteres).', 422);
      }
      override = { reason, status };
    }

    // Serialize spot assignment per tenant: two guards cannot hand out the same spot.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'parking:' + ctx.tenantId}))`;

    let assignedSpot: number | null = null;
    let parkingWarning: string | null = null;
    const wantsParking = !options.skipParking && (visit.needsParking || parkingSpot !== undefined);
    if (wantsParking) {
      const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
      const maxSpots = config?.spots ?? 0;
      if (parkingSpot === undefined && maxSpots === 0) {
        // V2: a building without parking configured must not block the entrance.
        parkingWarning = 'El edificio no tiene parqueaderos de visitas configurados; ingreso sin puesto asignado.';
      } else {
        const occupied = await tx.visit.findMany({
          where: {
            tenantId: ctx.tenantId,
            parkingSpot: { not: null },
            checkInAt: { not: null },
            checkOutAt: null,
          },
          select: { parkingSpot: true },
        });
        const occupiedSet = new Set(occupied.map((o) => o.parkingSpot));

        if (parkingSpot !== undefined) {
          if (parkingSpot < 1 || parkingSpot > maxSpots || occupiedSet.has(parkingSpot)) {
            throw new DomainError('PARKING_SPOT_UNAVAILABLE', 'El puesto de parqueadero no está disponible.', 409);
          }
          assignedSpot = parkingSpot;
        } else {
          for (let s = 1; s <= maxSpots; s++) {
            if (!occupiedSet.has(s)) {
              assignedSpot = s;
              break;
            }
          }
          if (assignedSpot === null) {
            throw new DomainError(
              'NO_PARKING_AVAILABLE',
              'No hay parqueaderos de visitas disponibles. Puedes ingresar a la visita sin parqueadero.',
              409,
              { canSkipParking: true },
            );
          }
        }
      }
    }

    const claimed = await tx.visit.updateMany({
      where: { id: visit.id, tenantId: ctx.tenantId, checkInAt: null, cancelledAt: null },
      data: { checkInAt: now, parkingSpot: assignedSpot },
    });
    if (claimed.count !== 1) {
      throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya tiene entrada registrada.', 409);
    }
    // V8: who admitted the visitor, from where, and with which parking spot.
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(now.getTime()),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action: 'VISIT_CHECKED_IN',
        entity: 'Visit',
        entityId: visit.id,
        channel: ctx.channel,
        after: {
          parkingSpot: assignedSpot,
          source: options.source ?? 'MANUAL',
          parkingSkipped: Boolean(options.skipParking),
          ...(override ? { override: { reason: override.reason, windowStatus: override.status } } : {}),
        },
      },
    });
    const updated = await tx.visit.findUniqueOrThrow({ where: { id: visit.id } });
    return { ...this.sanitizeVisit(updated), parkingWarning };
  }

  /** V5: a visit that has not entered can be cancelled; its pass stops working and shows no PII. */
  async cancelVisit(ctx: TenantContext, visitId: string, reason?: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: visitId, tenantId: ctx.tenantId } });
      if (!visit) throw new DomainError('VISIT_NOT_FOUND', 'Visita no encontrada.', 404);
      if (visit.cancelledAt) return this.sanitizeVisit(visit);
      if (visit.checkInAt) {
        throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya ingresó; registra su salida en lugar de cancelarla.', 409);
      }
      const claimed = await tx.visit.updateMany({
        where: { id: visit.id, tenantId: ctx.tenantId, checkInAt: null, cancelledAt: null },
        data: { cancelledAt: now, cancelledBy: ctx.actorId, cancelReason: reason?.trim() || null },
      });
      if (claimed.count !== 1) {
        throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya ingresó; registra su salida en lugar de cancelarla.', 409);
      }
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'VISIT_CANCELLED',
          entity: 'Visit',
          entityId: visit.id,
          channel: ctx.channel,
          after: { reason: reason?.trim() || null },
        },
      });
      const updated = await tx.visit.findUniqueOrThrow({ where: { id: visit.id } });
      return this.sanitizeVisit(updated);
    });
  }

  /**
   * Registers visitor exit and calculates C04 parking overtime charge into LedgerEntry if exceeded.
   * V1: the charge is capped at `maxBilledHours` (a forgotten exit must not bill days of parking);
   * only an ADMIN/SUPERADMIN can confirm the full amount (`confirmFullCharge`), and it is audited.
   */
  async checkOut(
    ctx: TenantContext,
    visitId: string,
    now: Date = new Date(),
    options: { confirmFullCharge?: boolean } = {},
  ) {
    if (options.confirmFullCharge && ctx.role !== 'ADMIN' && ctx.role !== 'SUPERADMIN') {
      throw new DomainError(
        'FULL_CHARGE_ADMIN_ONLY',
        'Solo un administrador puede confirmar el cobro completo sobre el tope.',
        403,
      );
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: visitId, tenantId: ctx.tenantId } });
      if (!visit || !visit.checkInAt) {
        throw new DomainError('VISIT_NOT_CHECKED_IN', 'La visita no tiene entrada registrada.', 422);
      }
      // Claim the exit atomically first: a repeated check-out must not charge overtime twice.
      const claimed = await tx.visit.updateMany({
        where: { id: visit.id, tenantId: ctx.tenantId, checkOutAt: null },
        data: { checkOutAt: now },
      });
      if (claimed.count !== 1) {
        throw new DomainError('VISIT_ALREADY_CHECKED_OUT', 'La visita ya tiene salida registrada.', 409);
      }

      let overtimeCents = 0;
      let cap: { fullCents: number; cappedCents: number; maxBilledHours: number; confirmed: boolean } | null = null;
      if (visit.parkingSpot !== null) {
        const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
        if (config) {
          const calc = calculateParkingOvertime(visit.checkInAt, now, {
            freeMinutes: config.freeMinutes,
            overtimeFeeCentsPerHour: config.overtimeFeeCentsPerHour,
            rounding: config.rounding,
          });
          overtimeCents = calc.feeCents;
          const maxHours = config.maxBilledHours ?? DEFAULT_MAX_BILLED_HOURS;
          if (calc.billedHours > maxHours) {
            const cappedCents = Math.round(maxHours * config.overtimeFeeCentsPerHour);
            cap = {
              fullCents: calc.feeCents,
              cappedCents,
              maxBilledHours: maxHours,
              confirmed: Boolean(options.confirmFullCharge),
            };
            if (!options.confirmFullCharge) overtimeCents = cappedCents;
          }
          if (overtimeCents > 0) {
            await tx.ledgerEntry.create({
              data: {
                id: generateUuidV7(now.getTime()),
                tenantId: ctx.tenantId,
                unitId: visit.hostUnitId,
                type: 'PARKING_OVERTIME',
                amountCents: overtimeCents,
                description: `Exceso parqueadero visitas (${calc.billedHours} h · puesto ${visit.parkingSpot})${
                  cap && !cap.confirmed ? ` · tope ${cap.maxBilledHours} h` : ''
                }`,
                reference: `VISIT:${visit.id}`,
              },
            });
          }
        }
      }

      const updated = await tx.visit.update({
        where: { id: visit.id },
        data: { checkOutAt: now, overtimeCents },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'VISIT_CHECKED_OUT',
          entity: 'Visit',
          entityId: visit.id,
          channel: ctx.channel,
          after: { overtimeCents, ...(cap ? { overCap: cap } : {}) },
        },
      });

      return { ...this.sanitizeVisit(updated), ...(cap ? { overtimeCapped: !cap.confirmed, fullOvertimeCents: cap.fullCents } : {}) };
    });
  }

  // --- V6: visitor blacklist ---------------------------------------------------------------

  async listBlacklist(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.visitorBlacklist.findMany({
        where: { tenantId: ctx.tenantId },
        orderBy: { createdAt: 'desc' },
        select: { id: true, nationalIdMask: true, reason: true, createdBy: true, createdAt: true },
      }),
    );
  }

  async addToBlacklist(ctx: TenantContext, input: { nationalId: string; reason: string }) {
    const cleanId = input.nationalId.trim();
    const reason = input.reason.trim();
    if (!cleanId || reason.length < 3) {
      throw new DomainError('INVALID_BLACKLIST_ENTRY', 'Indica la cédula y el motivo.', 422);
    }
    const hash = this.encryption.hashNationalId(cleanId);
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.visitorBlacklist.findFirst({ where: { tenantId: ctx.tenantId, nationalIdHash: hash } });
      if (existing) {
        throw new DomainError('BLACKLIST_DUPLICATE', 'Esta persona ya está en la lista de no admitidos.', 409);
      }
      const entry = await tx.visitorBlacklist.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          nationalIdHash: hash,
          nationalIdMask: maskNationalId(cleanId),
          reason,
          createdBy: ctx.actorId,
        },
        select: { id: true, nationalIdMask: true, reason: true, createdBy: true, createdAt: true },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'VISITOR_BLACKLISTED',
          entity: 'VisitorBlacklist',
          entityId: entry.id,
          channel: ctx.channel,
          after: { nationalIdMask: entry.nationalIdMask, reason },
        },
      });
      return entry;
    });
  }

  async removeFromBlacklist(ctx: TenantContext, entryId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const entry = await tx.visitorBlacklist.findFirst({ where: { id: entryId, tenantId: ctx.tenantId } });
      if (!entry) throw new DomainError('BLACKLIST_ENTRY_NOT_FOUND', 'Registro no encontrado.', 404);
      await tx.visitorBlacklist.delete({ where: { id: entry.id } });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'VISITOR_BLACKLIST_REMOVED',
          entity: 'VisitorBlacklist',
          entityId: entry.id,
          channel: ctx.channel,
          before: { nationalIdMask: entry.nationalIdMask },
        },
      });
      return { deleted: true };
    });
  }

  // --- V1 / V9: scheduled sweeps -----------------------------------------------------------

  /**
   * V1: alerts (once per visit) about visits still inside after `staleExitHours`, so the exit is
   * reviewed before the parking bill grows. Alert = audit entry + structured error log (no PII).
   */
  async sweepOverdueExits(now: Date = new Date()): Promise<{ alerts: number }> {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    let alerts = 0;
    for (const t of tenants) {
      const ctx: TenantContext = { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' };
      await this.prisma.withTenant(ctx, async (tx) => {
        const config = await tx.parkingConfig.findUnique({ where: { tenantId: t.id } });
        const cutoff = new Date(now.getTime() - (config?.staleExitHours ?? DEFAULT_STALE_EXIT_HOURS) * 3_600_000);
        const stale = await tx.visit.findMany({
          where: {
            tenantId: t.id,
            checkInAt: { not: null, lt: cutoff },
            checkOutAt: null,
            exitOverdueAlertedAt: null,
          },
          select: { id: true, checkInAt: true, parkingSpot: true },
          take: 200,
        });
        for (const v of stale) {
          const claimed = await tx.visit.updateMany({
            where: { id: v.id, tenantId: t.id, exitOverdueAlertedAt: null },
            data: { exitOverdueAlertedAt: now },
          });
          if (claimed.count !== 1) continue;
          await tx.auditLog.create({
            data: {
              id: generateUuidV7(now.getTime()),
              tenantId: t.id,
              actorType: 'SYSTEM',
              actorId: 'scheduler',
              action: 'VISIT_EXIT_OVERDUE_ALERT',
              entity: 'Visit',
              entityId: v.id,
              channel: 'SYSTEM',
              after: { checkInAt: v.checkInAt?.toISOString() ?? null, parkingSpot: v.parkingSpot },
            },
          });
          this.logger.error(JSON.stringify({ event: 'visit.exit_overdue', tenantId: t.id, visitId: v.id }));
          alerts++;
        }
      });
    }
    return { alerts };
  }

  /**
   * V9: anonymises closed visits older than `visitRetentionDays` (default 90; 0 = never). Open
   * visits are never touched. Ledger charges keep pointing at the visit id, without personal data.
   */
  async anonymizeOldVisits(now: Date = new Date()): Promise<{ anonymized: number }> {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    let anonymized = 0;
    for (const t of tenants) {
      const ctx: TenantContext = { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' };
      await this.prisma.withTenant(ctx, async (tx) => {
        const settings = await tx.tenantSettings.findUnique({
          where: { tenantId: t.id },
          select: { visitRetentionDays: true },
        });
        const days = settings?.visitRetentionDays ?? DEFAULT_RETENTION_DAYS;
        if (days <= 0) return;
        const cutoff = new Date(now.getTime() - days * 86_400_000);
        const res = await tx.visit.updateMany({
          where: {
            tenantId: t.id,
            anonymizedAt: null,
            expectedAt: { lt: cutoff },
            OR: [{ checkOutAt: { not: null } }, { checkInAt: null }],
          },
          data: {
            visitorName: ANONYMIZED_NAME,
            nationalIdEnc: '',
            nationalIdMask: '',
            nationalIdHash: null,
            plate: null,
            anonymizedAt: now,
          },
        });
        if (res.count === 0) return;
        anonymized += res.count;
        await tx.auditLog.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: t.id,
            actorType: 'SYSTEM',
            actorId: 'scheduler',
            action: 'VISITS_ANONYMIZED',
            entity: 'Visit',
            entityId: t.id,
            channel: 'SYSTEM',
            after: { count: res.count, retentionDays: days },
          },
        });
      });
    }
    return { anonymized };
  }

  /**
   * C02: Guard registers undeclared extra guests on an active reservation.
   */
  async registerUndeclaredGuests(
    ctx: TenantContext,
    input: { unitId: string; reservationId: string; count: number; idempotencyKey?: string },
  ) {
    if (!Number.isInteger(input.count) || input.count <= 0) {
      throw new DomainError('INVALID_GUEST_COUNT', 'La cantidad debe ser mayor a 0.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      await assertUnitInTenant(tx, ctx.tenantId, input.unitId);
      const reservation = await assertReservationInTenant(tx, ctx.tenantId, input.reservationId);
      if (reservation.unitId !== input.unitId) {
        throw new DomainError('RESERVATION_UNIT_MISMATCH', 'La reserva no pertenece a esa unidad.', 409);
      }
      if (!['CONFIRMED', 'COMPLETED'].includes(reservation.status)) {
        throw new DomainError('RESERVATION_NOT_ACTIVE', 'La reserva no está confirmada.', 409);
      }
      const settings = await tx.tenantSettings.findUniqueOrThrow({
        where: { tenantId: ctx.tenantId },
      });
      const amountCents = input.count * settings.extraGuestUndeclaredCents;
      if (amountCents <= 0) {
        throw new DomainError(
          'UNDECLARED_GUEST_FEE_ZERO',
          'La multa por invitado no declarado está configurada en USD 0.00.',
          422,
        );
      }
      // F13: a retried request (double tap, flaky network) with the same key charges only once.
      const key = input.idempotencyKey?.trim();
      const reference = key
        ? `UNDECLARED_GUEST:${input.reservationId}:${key}`
        : `UNDECLARED_GUEST:${input.reservationId}`;
      if (key) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`undeclared:${ctx.tenantId}:${reference}`}))`;
        const existing = await tx.ledgerEntry.findFirst({
          where: { tenantId: ctx.tenantId, unitId: input.unitId, reference },
        });
        if (existing) return { ...existing, chargedCents: existing.amountCents, duplicated: true };
      }
      const entry = await tx.ledgerEntry.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          type: 'EXTRA_GUEST',
          amountCents,
          description: `${input.count} invitado(s) extra no declarado(s) en reserva`,
          reference,
        },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'UNDECLARED_GUESTS_CHARGED',
          entity: 'LedgerEntry',
          entityId: entry.id,
          channel: ctx.channel,
          after: { count: input.count, amountCents },
        },
      });
      return { ...entry, chargedCents: amountCents, duplicated: false };
    });
  }

  /** F13: amount the guard is about to charge, shown before confirming. */
  async quoteUndeclaredGuests(ctx: TenantContext, count: number) {
    if (!Number.isInteger(count) || count <= 0) {
      throw new DomainError('INVALID_GUEST_COUNT', 'La cantidad debe ser mayor a 0.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId: ctx.tenantId },
        select: { extraGuestUndeclaredCents: true },
      });
      const unitCents = settings?.extraGuestUndeclaredCents ?? 0;
      return { count, unitCents, totalCents: unitCents * count };
    });
  }
}
