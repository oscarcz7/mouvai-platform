import { Inject, Injectable } from '@nestjs/common';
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

function computeVisitValidUntil(expectedAt: Date): Date {
  return new Date(expectedAt.getTime() + VISIT_PASS_VALIDITY_MS);
}

export type VisitQrStatus =
  | 'VALID_PENDING'
  | 'CHECKED_IN_NOW'
  | 'ALREADY_CHECKED_IN'
  | 'ALREADY_CHECKED_OUT'
  | 'EXPIRED'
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
}

@Injectable()
export class VisitsService {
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
        parking:
          config && v.parkingSpot !== null && v.checkInAt && !v.checkOutAt
            ? computeParkingLiveStatus(v.checkInAt, now, config)
            : null,
      }));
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

  async registerVisit(
    ctx: TenantContext,
    input: {
      hostUnitId: string;
      visitorName: string;
      nationalId: string;
      plate?: string;
      needsParking: boolean;
      expectedAt: string;
    },
  ) {
    const cleanId = input.nationalId.trim();
    return this.prisma.withTenant(ctx, async (tx) => {
      await assertUnitInTenant(tx, ctx.tenantId, input.hostUnitId);
      const created = await tx.visit.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          hostUnitId: input.hostUnitId,
          visitorName: input.visitorName.trim(),
          nationalIdEnc: this.encryption.encrypt(cleanId),
          nationalIdMask: maskNationalId(cleanId),
          plate: input.plate?.trim().toUpperCase(),
          needsParking: input.needsParking,
          expectedAt: new Date(input.expectedAt),
          registeredBy: ctx.actorId,
        },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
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
    });
  }

  private resolveVisitStatus(
    visit: { checkInAt: Date | null; checkOutAt: Date | null; expectedAt: Date },
    now: Date,
  ): { status: 'PENDING' | 'CHECKED_IN' | 'CHECKED_OUT' | 'EXPIRED'; validUntil: Date } {
    const validUntil = computeVisitValidUntil(visit.expectedAt);
    if (visit.checkOutAt) return { status: 'CHECKED_OUT', validUntil };
    if (visit.checkInAt) return { status: 'CHECKED_IN', validUntil };
    if (now > validUntil) return { status: 'EXPIRED', validUntil };
    return { status: 'PENDING', validUntil };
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
      return { tenant, visit, unit };
    });

    const { status, validUntil } = this.resolveVisitStatus(data.visit, now);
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
      return { tenant, visit, unit };
    });

    const { status, validUntil } = this.resolveVisitStatus(data.visit, now);
    const isUsable = status === 'PENDING' || status === 'CHECKED_IN';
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
      isExpired: status === 'EXPIRED',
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
      return { visit, unitNumber: unit?.number ?? null };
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

    const { visit, unitNumber } = found;
    const { status, validUntil } = this.resolveVisitStatus(visit, now);

    const base = {
      kind: 'VISIT' as const,
      visitId: visit.id,
      visitorName: visit.visitorName,
      nationalId: visit.nationalIdMask,
      unitNumber,
      plate: visit.plate,
      needsParking: visit.needsParking,
      parkingSpot: visit.parkingSpot,
      expectedAt: visit.expectedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      checkInAt: visit.checkInAt?.toISOString() ?? null,
      checkOutAt: visit.checkOutAt?.toISOString() ?? null,
    };

    if (status === 'CHECKED_OUT') {
      return {
        ...base,
        valid: false,
        status: 'ALREADY_CHECKED_OUT',
        message: 'Esta visita ya registró su salida del edificio.',
      };
    }

    if (status === 'CHECKED_IN') {
      return {
        ...base,
        valid: true,
        status: 'ALREADY_CHECKED_IN',
        message: 'Visita actualmente dentro del edificio.',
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

    if (autoCheckIn) {
      try {
        const checkedIn = await this.checkIn(ctx, visit.id, undefined, now);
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

  private sanitizeVisit<T extends { nationalIdEnc?: unknown; nationalIdMask: string }>(visit: T) {
    const { nationalIdEnc: _omitted, ...safe } = visit;
    return { ...safe, nationalId: visit.nationalIdMask };
  }

  async checkIn(ctx: TenantContext, visitId: string, parkingSpot?: number, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: visitId, tenantId: ctx.tenantId } });
      if (!visit) {
        throw new DomainError('VISIT_NOT_FOUND', 'Visita no encontrada.', 404);
      }
      if (visit.checkInAt) {
        // Re-check-in would reset the parking timer and dodge the overtime charge.
        throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya tiene entrada registrada.', 409);
      }

      // Serialize spot assignment per tenant: two guards cannot hand out the same spot.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'parking:' + ctx.tenantId}))`;

      let assignedSpot: number | null = null;
      if (visit.needsParking || parkingSpot !== undefined) {
        const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
        const maxSpots = config?.spots ?? 0;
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
            throw new DomainError('NO_PARKING_AVAILABLE', 'No hay parqueaderos de visitas disponibles.', 409);
          }
        }
      }

      const claimed = await tx.visit.updateMany({
        where: { id: visit.id, tenantId: ctx.tenantId, checkInAt: null },
        data: { checkInAt: now, parkingSpot: assignedSpot },
      });
      if (claimed.count !== 1) {
        throw new DomainError('VISIT_ALREADY_CHECKED_IN', 'La visita ya tiene entrada registrada.', 409);
      }
      const updated = await tx.visit.findUniqueOrThrow({ where: { id: visit.id } });
      return this.sanitizeVisit(updated);
    });
  }

  /**
   * Registers visitor exit and calculates C04 parking overtime charge into LedgerEntry if exceeded.
   */
  async checkOut(ctx: TenantContext, visitId: string, now: Date = new Date()) {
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
      if (visit.parkingSpot !== null) {
        const config = await tx.parkingConfig.findUnique({ where: { tenantId: ctx.tenantId } });
        if (config) {
          const calc = calculateParkingOvertime(visit.checkInAt, now, {
            freeMinutes: config.freeMinutes,
            overtimeFeeCentsPerHour: config.overtimeFeeCentsPerHour,
            rounding: config.rounding,
          });
          overtimeCents = calc.feeCents;
          if (overtimeCents > 0) {
            await tx.ledgerEntry.create({
              data: {
                id: generateUuidV7(now.getTime()),
                tenantId: ctx.tenantId,
                unitId: visit.hostUnitId,
                type: 'PARKING_OVERTIME',
                amountCents: overtimeCents,
                description: `Exceso parqueadero visitas (${calc.billedHours} h · puesto ${visit.parkingSpot})`,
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
          after: { overtimeCents },
        },
      });

      return this.sanitizeVisit(updated);
    });
  }

  /**
   * C02: Guard registers undeclared extra guests on an active reservation.
   */
  async registerUndeclaredGuests(
    ctx: TenantContext,
    input: { unitId: string; reservationId: string; count: number },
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
      const entry = await tx.ledgerEntry.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          type: 'EXTRA_GUEST',
          amountCents,
          description: `${input.count} invitado(s) extra no declarado(s) en reserva`,
          reference: `UNDECLARED_GUEST:${input.reservationId}`,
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
      return entry;
    });
  }
}
