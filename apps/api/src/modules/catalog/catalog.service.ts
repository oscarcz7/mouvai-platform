import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  generateUuidV7,
  type AmenityReservationPolicy,
  type OccupancyRole,
  type TenantContext,
} from '@mouvai/domain';
import {
  formatBuildingPolicyAddendum,
  resolveAmenityPolicy,
  type RuleAmenity,
  type RuleTenantSettings,
} from '@mouvai/rules';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  type AmenityFrequency,
  type AmenitySchedule,
  buildComboKey,
  validateAmenityInput,
} from './catalog.validation.js';
import { computeAutoMonthlyFeeCents } from '../cadastre/monthly-fee.js';
import { invalidateTenantConversationContext } from '../messaging/conversation-context.service.js';

export interface UpsertSettingsInput {
  monthlyFeePerSqmCents?: number;
  depositRequiredCents: number;
  arrearsToleranceMonths: number;
  paymentProofDeadlineMinutes: number;
  extraGuestDeclaredCents: number;
  extraGuestUndeclaredCents: number;
  entryMarginMinutes: number;
  generalAdvanceHours: number;
  shortNoticeAdvanceMinutes: number;
  frequencyWeekStart?: string;
  monthlyFeeDueDay?: number;
  confirmWithCleaningCharge?: boolean;
  demoteOwnerWithLongTermTenant?: boolean;
  defaultReservationPolicy?: AmenityReservationPolicy | Prisma.JsonValue | null;
  botInstructions?: string | null;
  cancellationPolicy?: Record<string, unknown> | null;
  autoGenerateMonthlyFees?: boolean;
  manualAdjustmentMaxCents?: number;
  paymentReviewSlaMinutes?: number;
  /** null = IN_REVIEW holds never expire. */
  paymentReviewExpiryMinutes?: number | null;
  /** WS4/V3: minutes before `expectedAt` from which a visit pass is accepted. */
  visitEarlyEntryMinutes?: number;
  /** WS4/V9: days before closed visits are anonymised (0 = never). */
  visitRetentionDays?: number;
  /** WS5/W6: minutes the WhatsApp bot stays paused after a human handoff. */
  waHandoffMinutes?: number;
  /** WS5/W4: max inbound WhatsApp messages per minute per resident. */
  waRateLimitPerMinute?: number;
  /** WS5/W4: daily LLM token cap per resident. */
  waDailyTokenCap?: number;
}

export interface UpsertAmenityInput {
  code: string;
  name: string;
  capacity: number;
  maxDurationMinutes: number;
  schedule?: AmenitySchedule;
  frequency?: AmenityFrequency | null;
  mode: 'SHARED' | 'EXCLUSIVE' | 'FREE_USE';
  advancePolicy: 'GENERAL' | 'SHORT_NOTICE_ALLOWED';
  appliesGuestQuota: boolean;
  requiresDeposit: boolean;
  cleaningFeeCents: number;
  hasReader: boolean;
  reservationPolicy?: AmenityReservationPolicy | null;
  mutuallyExclusiveAmenityIds?: string[];
}

@Injectable()
export class CatalogService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async recordAudit(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    action: string,
    entity: string,
    entityId: string,
    before: unknown,
    after: unknown,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action,
        entity,
        entityId,
        channel: ctx.channel,
        before: before ? (before as Prisma.InputJsonValue) : Prisma.JsonNull,
        after: after ? (after as Prisma.InputJsonValue) : Prisma.JsonNull,
      },
    });
  }

  async getSettings(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } }),
    );
  }

  async upsertSettings(ctx: TenantContext, input: UpsertSettingsInput) {
    const monthlyFeePerSqmCents = input.monthlyFeePerSqmCents ?? 0;
    if (
      monthlyFeePerSqmCents < 0 ||
      input.depositRequiredCents < 0 ||
      input.arrearsToleranceMonths < 0 ||
      input.paymentProofDeadlineMinutes <= 0 ||
      (input.monthlyFeeDueDay !== undefined &&
        (!Number.isInteger(input.monthlyFeeDueDay) || input.monthlyFeeDueDay < 1 || input.monthlyFeeDueDay > 31))
    ) {
      throw new DomainError('INVALID_SETTINGS', 'Los parámetros financieros contienen valores inválidos.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } });
      const data = {
        monthlyFeePerSqmCents,
        depositRequiredCents: input.depositRequiredCents,
        arrearsToleranceMonths: input.arrearsToleranceMonths,
        paymentProofDeadlineMinutes: input.paymentProofDeadlineMinutes,
        extraGuestDeclaredCents: input.extraGuestDeclaredCents,
        extraGuestUndeclaredCents: input.extraGuestUndeclaredCents,
        entryMarginMinutes: input.entryMarginMinutes,
        generalAdvanceHours: input.generalAdvanceHours,
        shortNoticeAdvanceMinutes: input.shortNoticeAdvanceMinutes,
        frequencyWeekStart: input.frequencyWeekStart ?? 'MONDAY',
        // Omitted = keep the stored value (DB default on create).
        ...(input.monthlyFeeDueDay !== undefined ? { monthlyFeeDueDay: input.monthlyFeeDueDay } : {}),
        ...(input.confirmWithCleaningCharge !== undefined
          ? { confirmWithCleaningCharge: input.confirmWithCleaningCharge }
          : {}),
        ...(input.demoteOwnerWithLongTermTenant !== undefined
          ? { demoteOwnerWithLongTermTenant: input.demoteOwnerWithLongTermTenant }
          : {}),
        ...(input.defaultReservationPolicy !== undefined
          ? {
              defaultReservationPolicy:
                input.defaultReservationPolicy !== null
                  ? (input.defaultReservationPolicy as unknown as Prisma.InputJsonValue)
                  : Prisma.JsonNull,
            }
          : {}),
        ...(input.botInstructions !== undefined
          ? { botInstructions: input.botInstructions?.trim() || null }
          : {}),
        ...(input.autoGenerateMonthlyFees !== undefined
          ? { autoGenerateMonthlyFees: input.autoGenerateMonthlyFees }
          : {}),
        ...(input.manualAdjustmentMaxCents !== undefined
          ? { manualAdjustmentMaxCents: input.manualAdjustmentMaxCents }
          : {}),
        ...(input.paymentReviewSlaMinutes !== undefined
          ? { paymentReviewSlaMinutes: input.paymentReviewSlaMinutes }
          : {}),
        ...(input.paymentReviewExpiryMinutes !== undefined
          ? { paymentReviewExpiryMinutes: input.paymentReviewExpiryMinutes }
          : {}),
        ...(input.visitEarlyEntryMinutes !== undefined
          ? { visitEarlyEntryMinutes: input.visitEarlyEntryMinutes }
          : {}),
        ...(input.waHandoffMinutes !== undefined ? { waHandoffMinutes: input.waHandoffMinutes } : {}),
        ...(input.waRateLimitPerMinute !== undefined ? { waRateLimitPerMinute: input.waRateLimitPerMinute } : {}),
        ...(input.waDailyTokenCap !== undefined ? { waDailyTokenCap: input.waDailyTokenCap } : {}),
        ...(input.visitRetentionDays !== undefined ? { visitRetentionDays: input.visitRetentionDays } : {}),
        // null (explicit clear) and undefined both store JSON null; Prisma rejects a raw null here.
        cancellationPolicy:
          input.cancellationPolicy !== undefined && input.cancellationPolicy !== null
            ? (input.cancellationPolicy as Prisma.InputJsonValue)
            : Prisma.JsonNull,
      };
      const saved = before
        ? await tx.tenantSettings.update({ where: { id: before.id }, data })
        : await tx.tenantSettings.create({
            data: { id: generateUuidV7(), tenantId: ctx.tenantId, ...data },
          });

      await this.recordAudit(tx, ctx, 'SETTINGS_UPDATED', 'TenantSettings', saved.id, before, saved);

      // Automatic unit fees follow the building rate; manual fees are left untouched.
      if ((before?.monthlyFeePerSqmCents ?? 0) !== saved.monthlyFeePerSqmCents) {
        const autoUnits = await tx.unit.findMany({
          where: { tenantId: ctx.tenantId, monthlyFeeIsManual: false },
          select: { id: true, areaSqm: true, monthlyFeeCents: true },
        });
        let recalculated = 0;
        for (const unit of autoUnits) {
          const next = computeAutoMonthlyFeeCents(unit.areaSqm, saved.monthlyFeePerSqmCents);
          if (next !== unit.monthlyFeeCents) {
            await tx.unit.update({ where: { id: unit.id }, data: { monthlyFeeCents: next } });
            recalculated++;
          }
        }
        if (recalculated > 0) {
          await this.recordAudit(
            tx,
            ctx,
            'UNIT_FEES_RECALCULATED',
            'TenantSettings',
            saved.id,
            { monthlyFeePerSqmCents: before?.monthlyFeePerSqmCents ?? 0 },
            { monthlyFeePerSqmCents: saved.monthlyFeePerSqmCents, recalculated },
          );
        }
      }
      invalidateTenantConversationContext(ctx.tenantId);
      return saved;
    });
  }

  async listUnitTypes(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.unitType.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { includedGuests: 'asc' } }),
    );
  }

  async upsertUnitType(
    ctx: TenantContext,
    input: { code: string; name: string; bedrooms?: number; includedGuests: number },
  ) {
    const bedrooms = input.bedrooms ?? 1;
    if (!Number.isInteger(input.includedGuests) || input.includedGuests < 0) {
      throw new DomainError('INVALID_UNIT_TYPE', 'Los invitados incluidos deben ser >= 0.', 422);
    }
    if (!Number.isInteger(bedrooms) || bedrooms < 0) {
      throw new DomainError('INVALID_UNIT_TYPE', 'Los dormitorios deben ser >= 0.', 422);
    }
    const code = input.code.trim().toUpperCase();
    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.unitType.findUnique({
        where: { tenantId_code: { tenantId: ctx.tenantId, code } },
      });
      const saved = before
        ? await tx.unitType.update({
            where: { id: before.id },
            data: { name: input.name.trim(), bedrooms, includedGuests: input.includedGuests },
          })
        : await tx.unitType.create({
            data: {
              id: generateUuidV7(),
              tenantId: ctx.tenantId,
              code,
              name: input.name.trim(),
              bedrooms,
              includedGuests: input.includedGuests,
            },
          });

      await this.recordAudit(tx, ctx, 'UNIT_TYPE_SAVED', 'UnitType', saved.id, before, saved);
      return saved;
    });
  }

  async deleteUnitType(ctx: TenantContext, id: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.unitType.findFirst({ where: { id, tenantId: ctx.tenantId } });
      if (!existing) {
        throw new DomainError('UNIT_TYPE_NOT_FOUND', 'Tipología no encontrada.', 404);
      }
      const inUse = await tx.unit.count({ where: { tenantId: ctx.tenantId, unitTypeId: id } });
      if (inUse > 0) {
        throw new DomainError(
          'UNIT_TYPE_IN_USE',
          `No se puede eliminar porque ${inUse} unidad(es) usan esta tipología.`,
          409,
        );
      }
      await tx.unitType.delete({ where: { id } });
      await this.recordAudit(tx, ctx, 'UNIT_TYPE_DELETED', 'UnitType', id, existing, null);
      return { deleted: true };
    });
  }

  async listAmenities(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.amenity.findMany({
        where: { tenantId: ctx.tenantId },
        include: { accessRules: true },
        orderBy: { name: 'asc' },
      }),
    );
  }

  async upsertAmenity(ctx: TenantContext, input: UpsertAmenityInput) {
    validateAmenityInput(input);
    const code = input.code.trim().toUpperCase();

    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.amenity.findUnique({
        where: { tenantId_code: { tenantId: ctx.tenantId, code } },
      });
      const data = {
        name: input.name.trim(),
        capacity: input.capacity,
        maxDurationMinutes: input.maxDurationMinutes,
        schedule:
          input.schedule !== undefined && input.schedule !== null
            ? (input.schedule as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        frequency:
          input.frequency !== undefined && input.frequency !== null
            ? (input.frequency as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        mode: input.mode,
        advancePolicy: input.advancePolicy,
        appliesGuestQuota: input.appliesGuestQuota,
        requiresDeposit: input.requiresDeposit,
        cleaningFeeCents: input.cleaningFeeCents,
        hasReader: input.hasReader,
        ...(input.reservationPolicy !== undefined
          ? {
              reservationPolicy:
                input.reservationPolicy !== null
                  ? (input.reservationPolicy as unknown as Prisma.InputJsonValue)
                  : Prisma.JsonNull,
            }
          : {}),
        ...(input.mutuallyExclusiveAmenityIds !== undefined
          ? { mutuallyExclusiveAmenityIds: input.mutuallyExclusiveAmenityIds }
          : {}),
      };

      const saved = before
        ? await tx.amenity.update({ where: { id: before.id }, data })
        : await tx.amenity.create({
            data: { id: generateUuidV7(), tenantId: ctx.tenantId, code, ...data },
          });

      await this.recordAudit(tx, ctx, 'AMENITY_SAVED', 'Amenity', saved.id, before, saved);
      invalidateTenantConversationContext(ctx.tenantId);
      return saved;
    });
  }

  async deleteAmenity(ctx: TenantContext, id: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.amenity.findFirst({ where: { id, tenantId: ctx.tenantId } });
      if (!existing) {
        throw new DomainError('AMENITY_NOT_FOUND', 'Área comunal no encontrada.', 404);
      }
      const inReservations = await tx.reservationAmenity.count({
        where: { tenantId: ctx.tenantId, amenityId: id },
      });
      if (inReservations > 0) {
        throw new DomainError(
          'AMENITY_IN_USE',
          `No se puede eliminar porque tiene ${inReservations} reserva(s) asociada(s).`,
          409,
        );
      }
      const [inCombos, inReaders] = await Promise.all([
        tx.cleaningCombo.count({
          where: { tenantId: ctx.tenantId, amenityIds: { has: id } },
        }),
        tx.reader.count({
          where: { tenantId: ctx.tenantId, amenityIds: { has: id } },
        }),
      ]);
      if (inCombos > 0) {
        throw new DomainError(
          'AMENITY_IN_COMBO',
          `No se puede eliminar porque forma parte de ${inCombos} combo(s) de limpieza. Elimina primero el combo.`,
          409,
        );
      }
      if (inReaders > 0) {
        throw new DomainError(
          'AMENITY_IN_READER',
          `No se puede eliminar porque está vinculada a ${inReaders} lector(es) de acceso. Desvincúlala primero.`,
          409,
        );
      }
      await tx.amenityAccessRule.deleteMany({ where: { tenantId: ctx.tenantId, amenityId: id } });
      await tx.amenity.delete({ where: { id } });
      await this.recordAudit(tx, ctx, 'AMENITY_DELETED', 'Amenity', id, existing, null);
      invalidateTenantConversationContext(ctx.tenantId);
      return { deleted: true };
    });
  }

  async setAccessRule(
    ctx: TenantContext,
    input: { amenityId: string; occupancyRole: OccupancyRole; allowed: boolean },
  ) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const amenity = await tx.amenity.findFirst({
        where: { id: input.amenityId, tenantId: ctx.tenantId },
      });
      if (!amenity) {
        throw new DomainError('AMENITY_NOT_FOUND', 'Área comunal no encontrada.', 404);
      }

      const before = await tx.amenityAccessRule.findUnique({
        where: {
          tenantId_amenityId_occupancyRole: {
            tenantId: ctx.tenantId,
            amenityId: input.amenityId,
            occupancyRole: input.occupancyRole,
          },
        },
      });

      const saved = before
        ? await tx.amenityAccessRule.update({
            where: { id: before.id },
            data: { allowed: input.allowed },
          })
        : await tx.amenityAccessRule.create({
            data: {
              id: generateUuidV7(),
              tenantId: ctx.tenantId,
              amenityId: input.amenityId,
              occupancyRole: input.occupancyRole,
              allowed: input.allowed,
            },
          });

      await this.recordAudit(tx, ctx, 'ACCESS_RULE_UPDATED', 'AmenityAccessRule', saved.id, before, saved);
      invalidateTenantConversationContext(ctx.tenantId);
      return saved;
    });
  }

  async listCleaningCombos(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.cleaningCombo.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { feeCents: 'asc' } }),
    );
  }

  async createCleaningCombo(
    ctx: TenantContext,
    input: { amenityIds: string[]; feeCents: number; capacityOverride?: number | null },
  ) {
    if (!Number.isInteger(input.feeCents) || input.feeCents <= 0) {
      throw new DomainError('INVALID_COMBO_FEE', 'La tarifa del combo debe ser mayor a 0.', 422);
    }
    const comboKey = buildComboKey(input.amenityIds);
    const sortedIds = comboKey.split('+');

    return this.prisma.withTenant(ctx, async (tx) => {
      const amenities = await tx.amenity.findMany({
        where: { tenantId: ctx.tenantId, id: { in: sortedIds } },
      });
      if (amenities.length !== sortedIds.length) {
        throw new DomainError('AMENITY_NOT_FOUND', 'Una o más áreas del combo no existen.', 404);
      }
      const withoutCleaning = amenities.find((a) => a.cleaningFeeCents <= 0);
      if (withoutCleaning) {
        throw new DomainError(
          'COMBO_REQUIRES_CLEANING_FEE',
          `El área "${withoutCleaning.name}" no tiene tarifa de limpieza y no puede incluirse en un combo.`,
          422,
        );
      }

      const duplicate = await tx.cleaningCombo.findUnique({
        where: { tenantId_comboKey: { tenantId: ctx.tenantId, comboKey } },
      });
      if (duplicate) {
        throw new DomainError(
          'DUPLICATE_COMBO',
          'Ya existe un combo con ese mismo conjunto de áreas.',
          409,
        );
      }

      const created = await tx.cleaningCombo.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          comboKey,
          amenityIds: sortedIds,
          feeCents: input.feeCents,
          ...(input.capacityOverride !== undefined ? { capacityOverride: input.capacityOverride } : {}),
        },
      });
      await this.recordAudit(tx, ctx, 'CLEANING_COMBO_CREATED', 'CleaningCombo', created.id, null, created);
      invalidateTenantConversationContext(ctx.tenantId);
      return created;
    });
  }

  async updateCleaningCombo(
    ctx: TenantContext,
    comboId: string,
    input: { feeCents: number; capacityOverride?: number | null },
  ) {
    if (!Number.isInteger(input.feeCents) || input.feeCents <= 0) {
      throw new DomainError('INVALID_COMBO_FEE', 'La tarifa del combo debe ser mayor a 0.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.cleaningCombo.findFirst({
        where: { id: comboId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('COMBO_NOT_FOUND', 'Combo no encontrado.', 404);
      }
      const updated = await tx.cleaningCombo.update({
        where: { id: existing.id },
        data: {
          feeCents: input.feeCents,
          ...(input.capacityOverride !== undefined ? { capacityOverride: input.capacityOverride } : {}),
        },
      });
      await this.recordAudit(
        tx,
        ctx,
        'CLEANING_COMBO_UPDATED',
        'CleaningCombo',
        existing.id,
        existing,
        updated,
      );
      invalidateTenantConversationContext(ctx.tenantId);
      return updated;
    });
  }

  async deleteCleaningCombo(ctx: TenantContext, comboId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.cleaningCombo.findFirst({
        where: { id: comboId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('COMBO_NOT_FOUND', 'Combo no encontrado.', 404);
      }
      await tx.cleaningCombo.delete({ where: { id: existing.id } });
      await this.recordAudit(tx, ctx, 'CLEANING_COMBO_DELETED', 'CleaningCombo', existing.id, existing, null);
      invalidateTenantConversationContext(ctx.tenantId);
      return { deleted: true };
    });
  }

  async getParkingConfig(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } }),
    );
  }

  async upsertParkingConfig(
    ctx: TenantContext,
    input: {
      spots: number;
      freeMinutes: number;
      overtimeFeeCentsPerHour: number;
      rounding?: string;
      alertMarginMinutes?: number;
      maxBilledHours?: number;
      staleExitHours?: number;
    },
  ) {
    if (
      input.spots < 0 ||
      input.freeMinutes < 0 ||
      input.overtimeFeeCentsPerHour < 0 ||
      (input.alertMarginMinutes !== undefined && input.alertMarginMinutes < 0) ||
      (input.maxBilledHours !== undefined && input.maxBilledHours < 1) ||
      (input.staleExitHours !== undefined && input.staleExitHours < 1)
    ) {
      throw new DomainError('INVALID_PARKING_CONFIG', 'Configuración de parqueaderos inválida.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
      const data = {
        spots: input.spots,
        freeMinutes: input.freeMinutes,
        overtimeFeeCentsPerHour: input.overtimeFeeCentsPerHour,
        rounding: input.rounding ?? 'CEIL_HOUR',
        ...(input.alertMarginMinutes !== undefined ? { alertMarginMinutes: input.alertMarginMinutes } : {}),
        ...(input.maxBilledHours !== undefined ? { maxBilledHours: input.maxBilledHours } : {}),
        ...(input.staleExitHours !== undefined ? { staleExitHours: input.staleExitHours } : {}),
      };
      const saved = before
        ? await tx.parkingConfig.update({ where: { id: before.id }, data })
        : await tx.parkingConfig.create({
            data: { id: generateUuidV7(), tenantId: ctx.tenantId, ...data },
          });
      await this.recordAudit(tx, ctx, 'PARKING_CONFIG_UPDATED', 'ParkingConfig', saved.id, before, saved);
      return saved;
    });
  }

  async listHolidays(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.tenantHoliday.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { date: 'asc' } }),
    );
  }

  async upsertHoliday(
    ctx: TenantContext,
    input: {
      date: string;
      name: string;
      closed?: boolean;
      customHours?: { open: string; close: string } | Array<{ open: string; close: string }> | null;
    },
  ) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const before = await tx.tenantHoliday.findUnique({
        where: { tenantId_date: { tenantId: ctx.tenantId, date: input.date } },
      });
      const data = {
        name: input.name.trim(),
        closed: input.closed ?? true,
        customHours:
          input.customHours !== undefined && input.customHours !== null
            ? (input.customHours as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
      };
      const saved = before
        ? await tx.tenantHoliday.update({ where: { id: before.id }, data })
        : await tx.tenantHoliday.create({
            data: { id: generateUuidV7(), tenantId: ctx.tenantId, date: input.date, ...data },
          });
      await this.recordAudit(tx, ctx, 'HOLIDAY_SAVED', 'TenantHoliday', saved.id, before, saved);
      invalidateTenantConversationContext(ctx.tenantId);
      return saved;
    });
  }

  async deleteHoliday(ctx: TenantContext, id: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.tenantHoliday.findFirst({ where: { id, tenantId: ctx.tenantId } });
      if (!existing) {
        throw new DomainError('HOLIDAY_NOT_FOUND', 'Feriado no encontrado.', 404);
      }
      await tx.tenantHoliday.delete({ where: { id } });
      await this.recordAudit(tx, ctx, 'HOLIDAY_DELETED', 'TenantHoliday', id, existing, null);
      invalidateTenantConversationContext(ctx.tenantId);
      return { deleted: true };
    });
  }

  /**
   * Generates the effective policy summary and Markdown manual addendum for the building
   * from a single source of truth (`resolveAmenityPolicy`).
   */
  async getPolicySummary(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, settings, amenities] = await Promise.all([
        tx.tenant.findUnique({ where: { id: ctx.tenantId }, select: { name: true, timezone: true } }),
        tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } }),
        tx.amenity.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: 'asc' } }),
      ]);
      const ruleSettings: RuleTenantSettings = {
        depositRequiredCents: settings?.depositRequiredCents ?? 0,
        arrearsToleranceMonths: settings?.arrearsToleranceMonths ?? 0,
        extraGuestDeclaredCents: settings?.extraGuestDeclaredCents ?? 0,
        generalAdvanceHours: settings?.generalAdvanceHours ?? 24,
        shortNoticeAdvanceMinutes: settings?.shortNoticeAdvanceMinutes ?? 60,
        frequencyWeekStart: settings?.frequencyWeekStart ?? 'MONDAY',
        confirmWithCleaningCharge: settings?.confirmWithCleaningCharge ?? false,
        cancellationPolicy: (settings?.cancellationPolicy as RuleTenantSettings['cancellationPolicy']) ?? null,
        defaultReservationPolicy:
          (settings?.defaultReservationPolicy as AmenityReservationPolicy | null) ?? null,
        demoteOwnerWithLongTermTenant: settings?.demoteOwnerWithLongTermTenant ?? true,
      };
      const resolved = amenities.map((a) => {
        const ruleAmenity: RuleAmenity = {
          id: a.id,
          code: a.code,
          name: a.name,
          capacity: a.capacity,
          maxDurationMinutes: a.maxDurationMinutes,
          schedule: (a.schedule as RuleAmenity['schedule']) ?? null,
          frequency: (a.frequency as RuleAmenity['frequency']) ?? null,
          mode: a.mode,
          advancePolicy: a.advancePolicy,
          appliesGuestQuota: a.appliesGuestQuota,
          requiresDeposit: a.requiresDeposit,
          cleaningFeeCents: a.cleaningFeeCents,
          reservationPolicy: (a.reservationPolicy as AmenityReservationPolicy | null) ?? null,
          mutuallyExclusiveAmenityIds: a.mutuallyExclusiveAmenityIds ?? [],
        };
        return {
          amenity: ruleAmenity,
          policy: resolveAmenityPolicy(ruleSettings, ruleAmenity),
        };
      });
      const buildingName = tenant?.name ?? 'Edificio';
      return {
        buildingName,
        timezone: tenant?.timezone ?? 'America/Guayaquil',
        markdown: formatBuildingPolicyAddendum(buildingName, resolved),
        amenities: resolved.map((r) => ({
          amenityId: r.amenity.id,
          code: r.amenity.code,
          name: r.amenity.name,
          policy: r.policy,
        })),
      };
    });
  }
}
