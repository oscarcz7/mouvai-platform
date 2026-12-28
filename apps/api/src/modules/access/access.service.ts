import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import QRCode from 'qrcode';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  generateEmployeeNo,
  generateNumericCardCode,
  parseScannedQrPayload,
  signPassToken,
  verifyPassToken,
} from './pass-token.js';
import { generateGatewayToken, hashGatewayToken, matchesLegacyGatewayToken } from './gateway-auth.js';
import { assertAmenitiesInTenant } from '../../common/prisma/tenant-refs.js';
import { VisitsService, type VisitQrVerificationResult } from '../visits/visits.service.js';

export const OPEN_DOOR_REASON_MAX_LENGTH = 500;
/** TTL de una orden de apertura remota: pasado este tiempo ya no se entrega ni se ejecuta (G1). */
export const OPEN_DOOR_TTL_MS = 45_000;
/** Intentos máximos de un REVOKE_CREDENTIAL antes de quedar en fallo definitivo (G2). */
export const REVOKE_MAX_ATTEMPTS = 8;
/** Minutos sin heartbeat tras los cuales se alerta que el gateway está caído (G11). */
export const GATEWAY_OFFLINE_ALERT_MINUTES_DEFAULT = 10;

const REVOKING_STATUSES = ['REVOKE_PENDING', 'REVOKED'] as const;

/** Backoff exponencial para reintentos de REVOKE: 30 s, 1 min, 2 min ... tope 15 min. */
export function revokeBackoffMs(attempts: number): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(15 * 60_000, 30_000 * 2 ** exp);
}

/** Enmascara un código de credencial dejando solo los últimos 4 caracteres (rol GUARD, G7). */
export function maskCredentialCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const tail = value.length > 4 ? value.slice(-4) : '';
  return `${'*'.repeat(Math.max(4, value.length - tail.length))}${tail}`;
}

function gatewayOfflineAlertMinutes(): number {
  const raw = Number(process.env['GATEWAY_OFFLINE_ALERT_MINUTES']);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : GATEWAY_OFFLINE_ALERT_MINUTES_DEFAULT;
}

function isGuard(ctx: TenantContext): boolean {
  return ctx.role === 'GUARD';
}

/** Clave natural de un evento cuando el gateway no envía externalEventId (G5). */
export function naturalEventKey(parts: {
  reader: string | null;
  employeeNo?: string | null;
  credentialCode?: string | null;
  result: string;
  occurredAtMs: number;
}): string {
  const raw = [parts.reader ?? '', parts.employeeNo ?? '', parts.credentialCode ?? '', parts.result, parts.occurredAtMs].join('|');
  return `nat:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

export interface UpsertReaderInput {
  id?: string;
  code: string;
  name: string;
  serial?: string;
  model?: string;
  protocol?: 'http' | 'https';
  ip: string;
  port?: number;
  doorNo?: number;
  firmware?: string;
  isGuardhouse?: boolean;
  amenityIds: string[];
}

export interface GatewayAckInput {
  ok: boolean;
  error?: string;
}

export interface GatewayHeartbeatInput {
  readers: Array<{
    readerId?: string;
    code?: string;
    online: boolean;
    firmware?: string;
  }>;
}

export interface GatewayEventInput {
  readerId?: string;
  readerCode?: string;
  employeeNo?: string;
  credentialCode?: string;
  result: 'GRANTED' | 'DENIED';
  occurredAt: string;
  /** Id único del evento en el lector (p. ej. serialNo ISAPI). Si falta se deriva una clave natural. */
  externalEventId?: string;
  rawPayload?: unknown;
}

function sanitizePhoneForWa(phone?: string | null): string {
  if (!phone) return '';
  return phone.replace(/[^\d]/g, '');
}

function formatDateTimeEc(date: Date, timezone: string): { dateText: string; timeText: string } {
  const dateText = date.toLocaleDateString('es-EC', {
    timeZone: timezone,
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const timeText = date.toLocaleTimeString('es-EC', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return { dateText, timeText };
}

export type ReservationQrStatus =
  | 'GRANTED'
  | 'TOO_EARLY'
  | 'EXPIRED'
  | 'REVOKED'
  | 'NOT_FOUND';

export interface ReservationQrVerificationResult {
  kind: 'RESERVATION';
  valid: boolean;
  status: ReservationQrStatus;
  message: string;
  reservationId: string | null;
  unitNumber: string | null;
  personName: string | null;
  amenities: string[];
  declaredAttendees: number | null;
  startsAt: string | null;
  endsAt: string | null;
  validFrom: string | null;
  validTo: string | null;
  employeeNo: string | null;
  code: string | null;
  readers: Array<{ id: string; code: string; name: string; status: string }>;
  /** OVER_CAPACITY: ya ingresaron tantas personas como las autorizadas (aviso, no bloquea). */
  warning: 'OVER_CAPACITY' | null;
  entriesCount: number | null;
  entriesLimit: number | null;
}

export type QrVerificationResult = VisitQrVerificationResult | ReservationQrVerificationResult;

@Injectable()
export class AccessService {
  private readonly logger = new Logger(AccessService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(VisitsService) private readonly visitsService?: VisitsService,
  ) {}

  private async resolveTenantId(tenantIdOrCode: string): Promise<string> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      tenantIdOrCode,
    );
    const tenant = await this.prisma.tenant.findFirst({
      where: isUuid ? { id: tenantIdOrCode } : { code: tenantIdOrCode },
      select: { id: true },
    });
    if (!tenant) {
      throw new DomainError('TENANT_NOT_FOUND', 'Edificio no encontrado para el gateway.', 404);
    }
    return tenant.id;
  }

  /**
   * Authenticates an Edge Gateway and returns the tenant it belongs to.
   * The tenant is derived from the per-tenant token; the client-supplied hint is only
   * used by the legacy shared dev token (disabled in production).
   */
  async resolveGatewayTenant(token: string | undefined, tenantHint?: string): Promise<string> {
    const invalid = () =>
      new DomainError('INVALID_GATEWAY_TOKEN', 'Token de Edge Gateway inválido.', 401);
    if (!token) throw invalid();

    const tenant = await this.prisma.tenant.findUnique({
      where: { gatewayTokenHash: hashGatewayToken(token) },
      select: { id: true },
    });
    if (tenant) return tenant.id;

    if (matchesLegacyGatewayToken(token)) {
      if (!tenantHint) {
        throw new DomainError('TENANT_REQUIRED', 'Falta x-tenant-id o ?tenant=', 400);
      }
      return this.resolveTenantId(tenantHint);
    }
    throw invalid();
  }

  /** Issues a new gateway token for the tenant (plaintext returned once) and revokes the old one. */
  async rotateGatewayToken(ctx: TenantContext, now: Date = new Date()) {
    const token = generateGatewayToken();
    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.tenant.update({
        where: { id: ctx.tenantId },
        data: { gatewayTokenHash: hashGatewayToken(token), gatewayTokenRotatedAt: now },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'GATEWAY_TOKEN_ROTATED',
          entity: 'Tenant',
          entityId: ctx.tenantId,
          channel: ctx.channel,
          after: { rotatedAt: now.toISOString() },
        },
      });
    });
    return { token, rotatedAt: now.toISOString() };
  }

  /**
   * Issues a temporary QR credential for a CONFIRMED reservation inside an existing tenant transaction,
   * and enqueues UPSERT_CREDENTIAL commands for all Hikvision readers linked to its amenities.
   */
  async issueCredentialForReservationInTx(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    reservationId: string,
    now: Date = new Date(),
  ) {
    const reservation = await tx.reservation.findFirst({
      where: { id: reservationId, tenantId: ctx.tenantId },
      include: {
        amenities: { include: { amenity: true } },
        person: { select: { fullName: true } },
        unit: { select: { number: true } },
        credentials: {
          where: { syncStatus: { in: ['PENDING', 'LOADED', 'ERROR'] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!reservation) {
      throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
    }
    if (reservation.status !== 'CONFIRMED') {
      return null;
    }
    if (reservation.credentials.length > 0) {
      return reservation.credentials[0]!;
    }

    const settings = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } });
    const entryMarginMinutes = settings?.entryMarginMinutes ?? 10;

    const validFrom = new Date(reservation.startsAt.getTime() - entryMarginMinutes * 60_000);
    const validTo = reservation.endsAt;

    const amenityIds = reservation.amenities.map((a) => a.amenityId);
    const readers =
      amenityIds.length > 0
        ? await tx.reader.findMany({
            where: {
              tenantId: ctx.tenantId,
              amenityIds: { hasSome: amenityIds },
            },
          })
        : [];

    const employeeNo = generateEmployeeNo();
    const code = generateNumericCardCode();
    const credentialId = generateUuidV7(now.getTime());

    const credential = await tx.credential.create({
      data: {
        id: credentialId,
        tenantId: ctx.tenantId,
        reservationId: reservation.id,
        employeeNo,
        code,
        readerIds: readers.map((r) => r.id),
        validFrom,
        validTo,
        syncStatus: 'PENDING',
      },
    });

    const holderName = reservation.unit
      ? `Depto ${reservation.unit.number}`
      : reservation.person?.fullName?.slice(0, 28) || 'Reserva';

    for (const reader of readers) {
      await tx.gatewayCommand.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: reader.id,
          credentialId: credential.id,
          idempotencyKey: `upsert:${credential.id}:${reader.id}`,
          type: 'UPSERT_CREDENTIAL',
          payload: {
            employeeNo: credential.employeeNo,
            cardNo: credential.code,
            name: holderName,
            validFrom: credential.validFrom.toISOString(),
            validTo: credential.validTo.toISOString(),
            doorNo: reader.doorNo,
          },
          status: 'PENDING',
        },
      });
    }

    await tx.auditLog.create({
      data: {
        id: generateUuidV7(now.getTime()),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action: 'CREDENTIAL_ISSUED',
        entity: 'Credential',
        entityId: credential.id,
        channel: ctx.channel,
        after: {
          reservationId: reservation.id,
          employeeNo: credential.employeeNo,
          readerCount: readers.length,
          validFrom: credential.validFrom.toISOString(),
          validTo: credential.validTo.toISOString(),
        },
      },
    });

    return credential;
  }

  /**
   * Revokes active credentials for a cancelled reservation and enqueues REVOKE_CREDENTIAL commands.
   */
  async revokeCredentialsForReservationInTx(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    reservationId: string,
    now: Date = new Date(),
  ): Promise<number> {
    const credentials = await tx.credential.findMany({
      where: {
        tenantId: ctx.tenantId,
        reservationId,
        syncStatus: { in: ['PENDING', 'LOADED', 'ERROR'] },
      },
    });

    for (const cred of credentials) {
      const nextStatus = cred.readerIds.length > 0 ? 'REVOKE_PENDING' : 'REVOKED';
      await tx.credential.update({
        where: { id: cred.id },
        data: { syncStatus: nextStatus },
      });
      // G3: un UPSERT aún no entregado no debe cargar una credencial que ya se revoca.
      await tx.gatewayCommand.updateMany({
        where: { tenantId: ctx.tenantId, credentialId: cred.id, type: 'UPSERT_CREDENTIAL', status: 'PENDING' },
        data: { status: 'EXPIRED', lastError: 'Credencial en revocación' },
      });

      for (const readerId of cred.readerIds) {
        const key = `revoke:${cred.id}:${readerId}`;
        const existingCmd = await tx.gatewayCommand.findUnique({
          where: { tenantId_idempotencyKey: { tenantId: ctx.tenantId, idempotencyKey: key } },
        });
        if (!existingCmd) {
          await tx.gatewayCommand.create({
            data: {
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              readerId,
              credentialId: cred.id,
              idempotencyKey: key,
              type: 'REVOKE_CREDENTIAL',
              payload: {
                employeeNo: cred.employeeNo,
                cardNo: cred.code,
              },
              status: 'PENDING',
            },
          });
        }
      }

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'CREDENTIAL_REVOKED',
          entity: 'Credential',
          entityId: cred.id,
          channel: ctx.channel,
          before: { syncStatus: cred.syncStatus },
          after: { syncStatus: nextStatus, reservationId },
        },
      });
    }

    return credentials.length;
  }

  /**
   * Updates an existing reservation's active QR credential window and linked readers
   * when the reservation is edited, revoking removed readers and upserting current ones.
   */
  async syncUpdatedReservationCredentialInTx(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    reservationId: string,
    now: Date = new Date(),
  ) {
    const reservation = await tx.reservation.findFirst({
      where: { id: reservationId, tenantId: ctx.tenantId },
      include: {
        amenities: true,
        unit: { select: { number: true } },
        person: { select: { fullName: true } },
        credentials: {
          where: { syncStatus: { in: ['PENDING', 'LOADED', 'ERROR'] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!reservation || reservation.status !== 'CONFIRMED') return null;

    const existingCred = reservation.credentials[0];
    if (!existingCred) {
      return this.issueCredentialForReservationInTx(tx, ctx, reservationId, now);
    }

    const settings = await tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } });
    const entryMarginMinutes = settings?.entryMarginMinutes ?? 10;
    const validFrom = new Date(reservation.startsAt.getTime() - entryMarginMinutes * 60_000);
    const validTo = reservation.endsAt;

    const amenityIds = reservation.amenities.map((a) => a.amenityId);
    const readers =
      amenityIds.length > 0
        ? await tx.reader.findMany({
            where: { tenantId: ctx.tenantId, amenityIds: { hasSome: amenityIds } },
          })
        : [];
    const nextReaderIds = readers.map((r) => r.id);
    const removedReaderIds = existingCred.readerIds.filter((id) => !nextReaderIds.includes(id));

    const updatedCred = await tx.credential.update({
      where: { id: existingCred.id },
      data: {
        validFrom,
        validTo,
        readerIds: nextReaderIds,
        syncStatus: 'PENDING',
        lastError: null,
      },
    });

    for (const removedReaderId of removedReaderIds) {
      await tx.gatewayCommand.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: removedReaderId,
          credentialId: updatedCred.id,
          idempotencyKey: `revoke-edit:${updatedCred.id}:${removedReaderId}:${now.getTime()}`,
          type: 'REVOKE_CREDENTIAL',
          payload: {
            employeeNo: updatedCred.employeeNo,
            cardNo: updatedCred.code,
          },
          status: 'PENDING',
        },
      });
    }

    const holderName = reservation.unit
      ? `Depto ${reservation.unit.number}`
      : reservation.person?.fullName?.slice(0, 28) || 'Reserva';

    for (const reader of readers) {
      await tx.gatewayCommand.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: reader.id,
          credentialId: updatedCred.id,
          idempotencyKey: `upsert-edit:${updatedCred.id}:${reader.id}:${now.getTime()}`,
          type: 'UPSERT_CREDENTIAL',
          payload: {
            employeeNo: updatedCred.employeeNo,
            cardNo: updatedCred.code,
            name: holderName,
            validFrom: updatedCred.validFrom.toISOString(),
            validTo: updatedCred.validTo.toISOString(),
            doorNo: reader.doorNo,
          },
          status: 'PENDING',
        },
      });
    }

    return updatedCred;
  }

  /**
   * Returns the complete QR ticket payload for a confirmed reservation, including
   * QR image (PNG data URL), signed public pass link, and ready-to-send WhatsApp message/URL.
   */
  async getReservationTicket(ctx: TenantContext, reservationId: string) {
    const data = await this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, reservation] = await Promise.all([
        tx.tenant.findUnique({ where: { id: ctx.tenantId } }),
        tx.reservation.findFirst({
          where: { id: reservationId, tenantId: ctx.tenantId },
          include: {
            unit: { select: { id: true, number: true } },
            person: { select: { id: true, fullName: true, waPhone: true } },
            amenities: { include: { amenity: { select: { id: true, code: true, name: true } } } },
            credentials: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        }),
      ]);

      if (!tenant || !reservation) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'Reserva no encontrada.', 404);
      }
      if (reservation.status !== 'CONFIRMED') {
        throw new DomainError(
          'RESERVATION_NOT_CONFIRMED',
          'Solo las reservas confirmadas tienen ticket QR disponible.',
          422,
        );
      }

      let credential = reservation.credentials[0] ?? null;
      if (!credential) {
        credential = await this.issueCredentialForReservationInTx(tx, ctx, reservation.id);
      }
      if (!credential) {
        throw new DomainError('CREDENTIAL_UNAVAILABLE', 'No se pudo generar la credencial QR.', 500);
      }

      const linkedReaders =
        credential.readerIds.length > 0
          ? await tx.reader.findMany({
              where: { tenantId: ctx.tenantId, id: { in: credential.readerIds } },
              select: { id: true, code: true, name: true, status: true, ip: true },
            })
          : [];

      return { tenant, reservation, credential, linkedReaders };
    });

    const qrDataUrl = await QRCode.toDataURL(data.credential.code, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 360,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    // Public pass stays readable until 2 hours after validTo (displays "Expirado" once validTo passes)
    const tokenExp = Math.floor(data.credential.validTo.getTime() / 1000) + 7200;
    const passToken = signPassToken({
      cid: data.credential.id,
      tid: ctx.tenantId,
      exp: tokenExp,
    });
    const publicWebUrl = (process.env['PUBLIC_WEB_URL'] || 'http://localhost:3000').replace(/\/$/, '');
    const passUrl = `${publicWebUrl}/passes/${passToken}`;

    const tz = data.tenant.timezone || 'America/Guayaquil';
    const startFmt = formatDateTimeEc(data.reservation.startsAt, tz);
    const endFmt = formatDateTimeEc(data.reservation.endsAt, tz);
    const validFromFmt = formatDateTimeEc(data.credential.validFrom, tz);
    const amenityNames = data.reservation.amenities.map((a) => a.amenity.name).join(' + ');
    const unitLabel = data.reservation.unit ? `Depto. ${data.reservation.unit.number}` : 'Administración';

    const whatsappLines = [
      `🎟️ *TICKET DE RESERVA — ${data.tenant.name.toUpperCase()}*`,
      ``,
      `📍 *Espacio:* ${amenityNames}`,
      `📅 *Fecha:* ${startFmt.dateText}`,
      `⏰ *Horario:* ${startFmt.timeText} – ${endFmt.timeText}`,
      `👥 *Personas:* ${data.reservation.declaredAttendees}`,
      `🏠 *Unidad:* ${unitLabel}${data.reservation.person ? ` (${data.reservation.person.fullName})` : ''}`,
      `🔑 *Acceso habilitado desde:* ${validFromFmt.timeText}`,
      `🆔 *Código QR:* ${data.credential.code}`,
      ``,
      `📲 *Abre tu pase con código QR aquí:*`,
      passUrl,
      ``,
      `_Presenta el código QR en la cámara del lector al ingresar._`,
    ];
    const whatsappMessage = whatsappLines.join('\n');
    const waPhone = sanitizePhoneForWa(data.reservation.person?.waPhone);
    const whatsappUrl = waPhone
      ? `https://wa.me/${waPhone}?text=${encodeURIComponent(whatsappMessage)}`
      : `https://wa.me/?text=${encodeURIComponent(whatsappMessage)}`;

    return {
      reservationId: data.reservation.id,
      tenantName: data.tenant.name,
      tenantLogoUrl: data.tenant.logoUrl ?? null,
      timezone: tz,
      amenities: data.reservation.amenities.map((a) => a.amenity),
      unitNumber: data.reservation.unit?.number ?? null,
      personName: data.reservation.person?.fullName ?? null,
      personWaPhone: data.reservation.person?.waPhone ?? null,
      startsAt: data.reservation.startsAt.toISOString(),
      endsAt: data.reservation.endsAt.toISOString(),
      declaredAttendees: data.reservation.declaredAttendees,
      status: data.reservation.status,
      credential: {
        id: data.credential.id,
        employeeNo: data.credential.employeeNo,
        code: data.credential.code,
        validFrom: data.credential.validFrom.toISOString(),
        validTo: data.credential.validTo.toISOString(),
        syncStatus: data.credential.syncStatus,
        lastError: data.credential.lastError,
        syncedAt: data.credential.syncedAt?.toISOString() ?? null,
      },
      readers: data.linkedReaders,
      qrDataUrl,
      passToken,
      passUrl,
      whatsappMessage,
      whatsappUrl,
    };
  }

  /**
   * Ticket para el dashboard según rol (G7): la garita verifica, no emite. Para GUARD se quitan
   * QR, enlace y mensaje, y los códigos salen enmascarados.
   */
  async getReservationTicketForStaff(ctx: TenantContext, reservationId: string) {
    const ticket = await this.getReservationTicket(ctx, reservationId);
    if (!isGuard(ctx)) return ticket;
    return {
      ...ticket,
      personWaPhone: null as string | null,
      credential: {
        ...ticket.credential,
        code: maskCredentialCode(ticket.credential.code) ?? '',
        employeeNo: maskCredentialCode(ticket.credential.employeeNo) ?? '',
      },
      qrDataUrl: null as string | null,
      passToken: null as string | null,
      passUrl: null as string | null,
      whatsappMessage: null as string | null,
      whatsappUrl: null as string | null,
    };
  }

  /**
   * Public endpoint backing /passes/:token — verified via HMAC signature, returns zero PII.
   */
  async getPublicPass(token: string) {
    const payload = verifyPassToken(token);
    if (!payload) {
      throw new DomainError('INVALID_PASS_TOKEN', 'El enlace del pase no es válido o fue alterado.', 404);
    }

    const systemCtx: TenantContext = {
      tenantId: payload.tid,
      actorType: 'SYSTEM',
      actorId: 'public-pass',
      channel: 'SYSTEM',
    };

    const data = await this.prisma.withTenant(systemCtx, async (tx) => {
      const [tenant, credential] = await Promise.all([
        tx.tenant.findUnique({ where: { id: payload.tid }, select: { name: true, timezone: true, logoUrl: true } }),
        tx.credential.findFirst({
          where: { id: payload.cid, tenantId: payload.tid },
          include: {
            reservation: {
              include: {
                unit: { select: { number: true } },
                amenities: { include: { amenity: { select: { name: true, code: true } } } },
              },
            },
          },
        }),
      ]);
      if (!tenant || !credential || !credential.reservation) {
        throw new DomainError('PASS_NOT_FOUND', 'Pase digital no encontrado.', 404);
      }
      return { tenant, credential, reservation: credential.reservation };
    });

    const now = new Date();
    const isRevoked =
      data.credential.syncStatus === 'REVOKED' ||
      data.credential.syncStatus === 'REVOKE_PENDING' ||
      data.reservation.status === 'CANCELLED';
    const isExpired = now > data.credential.validTo;

    const qrDataUrl =
      !isRevoked && !isExpired
        ? await QRCode.toDataURL(data.credential.code, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 380,
            color: { dark: '#111827', light: '#FFFFFF' },
          })
        : null;

    return {
      tenantName: data.tenant.name,
      tenantLogoUrl: data.tenant.logoUrl ?? null,
      timezone: data.tenant.timezone || 'America/Guayaquil',
      amenities: data.reservation.amenities.map((a) => a.amenity.name),
      unitNumber: data.reservation.unit?.number ?? null,
      declaredAttendees: data.reservation.declaredAttendees,
      startsAt: data.reservation.startsAt.toISOString(),
      endsAt: data.reservation.endsAt.toISOString(),
      validFrom: data.credential.validFrom.toISOString(),
      validTo: data.credential.validTo.toISOString(),
      employeeNo: isExpired || isRevoked ? null : data.credential.employeeNo,
      code: isRevoked || isExpired ? null : data.credential.code,
      syncStatus: data.credential.syncStatus,
      reservationStatus: data.reservation.status,
      isRevoked,
      isExpired,
      qrDataUrl,
    };
  }

  /**
   * Re-enqueues UPSERT_CREDENTIAL commands for a reservation's credential
   * (useful right after connecting a new Hikvision reader tomorrow).
   */
  async resyncReservationCredential(ctx: TenantContext, reservationId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const reservation = await tx.reservation.findFirst({
        where: { id: reservationId, tenantId: ctx.tenantId },
        include: {
          amenities: true,
          unit: { select: { number: true } },
          person: { select: { fullName: true } },
          credentials: {
            where: { syncStatus: { in: ['PENDING', 'LOADED', 'ERROR'] } },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });
      if (!reservation || reservation.status !== 'CONFIRMED') {
        throw new DomainError('RESERVATION_NOT_CONFIRMED', 'La reserva debe estar confirmada.', 422);
      }

      let credential = reservation.credentials[0] ?? null;
      if (!credential) {
        credential = await this.issueCredentialForReservationInTx(tx, ctx, reservationId, now);
      }
      if (!credential) {
        throw new DomainError('CREDENTIAL_UNAVAILABLE', 'No hay credencial para sincronizar.', 404);
      }

      const amenityIds = reservation.amenities.map((a) => a.amenityId);
      const readers = await tx.reader.findMany({
        where: { tenantId: ctx.tenantId, amenityIds: { hasSome: amenityIds } },
      });

      await tx.credential.update({
        where: { id: credential.id },
        data: {
          readerIds: readers.map((r) => r.id),
          syncStatus: 'PENDING',
          lastError: null,
        },
      });

      const holderName = reservation.unit
        ? `Depto ${reservation.unit.number}`
        : reservation.person?.fullName?.slice(0, 28) || 'Reserva';

      const queued: string[] = [];
      for (const reader of readers) {
        const cmd = await tx.gatewayCommand.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: ctx.tenantId,
            readerId: reader.id,
            credentialId: credential.id,
            idempotencyKey: `resync:${credential.id}:${reader.id}:${now.getTime()}`,
            type: 'UPSERT_CREDENTIAL',
            payload: {
              employeeNo: credential.employeeNo,
              cardNo: credential.code,
              name: holderName,
              validFrom: credential.validFrom.toISOString(),
              validTo: credential.validTo.toISOString(),
              doorNo: reader.doorNo,
            },
            status: 'PENDING',
          },
        });
        queued.push(cmd.id);
      }

      return { credentialId: credential.id, readerCount: readers.length, commandIds: queued };
    });
  }

  // --- Readers CRUD & Remote Open ---

  async listReaders(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.reader.findMany({
        // G9: el rol GUARD solo ve los lectores marcados como de garita.
        where: { tenantId: ctx.tenantId, ...(isGuard(ctx) ? { isGuardhouse: true } : {}) },
        orderBy: { code: 'asc' },
      }),
    );
  }

  async upsertReader(ctx: TenantContext, input: UpsertReaderInput, now: Date = new Date()) {
    if (!input.code.trim() || !input.name.trim() || !input.ip.trim()) {
      throw new DomainError('INVALID_READER', 'Código, nombre e IP del lector son obligatorios.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      await assertAmenitiesInTenant(tx, ctx.tenantId, input.amenityIds ?? []);
      const code = input.code.trim().toUpperCase();
      const existing = input.id
        ? await tx.reader.findFirst({ where: { id: input.id, tenantId: ctx.tenantId } })
        : await tx.reader.findUnique({ where: { tenantId_code: { tenantId: ctx.tenantId, code } } });

      const reader = existing
        ? await tx.reader.update({
            where: { id: existing.id },
            data: {
              code,
              name: input.name.trim(),
              serial: input.serial?.trim() || null,
              model: input.model?.trim() || 'DS-K1T344EBFWX-E1',
              protocol: input.protocol === 'https' ? 'https' : 'http',
              ip: input.ip.trim(),
              port: input.port ?? (input.protocol === 'https' ? 443 : 80),
              doorNo: input.doorNo ?? 1,
              firmware: input.firmware?.trim() || existing.firmware,
              isGuardhouse: input.isGuardhouse ?? existing.isGuardhouse,
              amenityIds: Array.from(new Set(input.amenityIds)),
            },
          })
        : await tx.reader.create({
            data: {
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              code,
              name: input.name.trim(),
              serial: input.serial?.trim() || null,
              model: input.model?.trim() || 'DS-K1T344EBFWX-E1',
              protocol: input.protocol === 'https' ? 'https' : 'http',
              ip: input.ip.trim(),
              port: input.port ?? (input.protocol === 'https' ? 443 : 80),
              doorNo: input.doorNo ?? 1,
              firmware: input.firmware?.trim() || null,
              isGuardhouse: input.isGuardhouse ?? true,
              amenityIds: Array.from(new Set(input.amenityIds)),
            },
          });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: existing ? 'READER_UPDATED' : 'READER_CREATED',
          entity: 'Reader',
          entityId: reader.id,
          channel: ctx.channel,
          after: {
            code: reader.code,
            ip: reader.ip,
            doorNo: reader.doorNo,
            isGuardhouse: reader.isGuardhouse,
            amenityIds: reader.amenityIds,
          },
        },
      });

      return reader;
    });
  }

  async deleteReader(ctx: TenantContext, readerId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.reader.findFirst({ where: { id: readerId, tenantId: ctx.tenantId } });
      if (!existing) {
        throw new DomainError('READER_NOT_FOUND', 'Lector no encontrado.', 404);
      }

      // G10: las órdenes aún no ejecutadas sobre este lector ya no tienen destino.
      await tx.gatewayCommand.updateMany({
        where: {
          tenantId: ctx.tenantId,
          readerId: existing.id,
          status: { in: ['PENDING', 'PROCESSING'] },
          type: { in: ['UPSERT_CREDENTIAL', 'OPEN_DOOR', 'PING'] },
        },
        data: { status: 'EXPIRED', lastError: 'Lector eliminado' },
      });
      // Los REVOKE aún no entregados se reemplazan por los que llevan la foto del lector.
      await tx.gatewayCommand.updateMany({
        where: {
          tenantId: ctx.tenantId,
          readerId: existing.id,
          status: 'PENDING',
          type: 'REVOKE_CREDENTIAL',
        },
        data: { status: 'EXPIRED', lastError: 'Reemplazado por revocación de lector eliminado' },
      });

      // G10: revocar en el equipo las credenciales cargadas en este lector. Al borrar el lector el
      // comando pierde su relación, por eso se guarda una foto del destino en el payload.
      const credentials = await tx.credential.findMany({
        where: {
          tenantId: ctx.tenantId,
          readerIds: { has: existing.id },
          syncStatus: { in: ['PENDING', 'LOADED', 'ERROR', 'REVOKE_PENDING'] },
        },
      });
      let revokeQueued = 0;
      for (const cred of credentials) {
        const loadedHere = cred.syncStatus !== 'PENDING' || cred.syncedAt !== null;
        if (loadedHere) {
          await tx.gatewayCommand.create({
            data: {
              id: generateUuidV7(now.getTime()),
              tenantId: ctx.tenantId,
              readerId: existing.id,
              credentialId: cred.id,
              idempotencyKey: `revoke-reader-delete:${cred.id}:${existing.id}`,
              type: 'REVOKE_CREDENTIAL',
              payload: {
                employeeNo: cred.employeeNo,
                cardNo: cred.code,
                readerSnapshot: {
                  id: existing.id,
                  code: existing.code,
                  name: existing.name,
                  protocol: existing.protocol,
                  ip: existing.ip,
                  port: existing.port,
                  doorNo: existing.doorNo,
                },
              },
              status: 'PENDING',
            },
          });
          revokeQueued++;
        }
        const remaining = cred.readerIds.filter((id) => id !== existing.id);
        await tx.credential.update({
          where: { id: cred.id },
          data: { readerIds: remaining },
        });
      }

      await tx.reader.delete({ where: { id: existing.id } });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'READER_DELETED',
          entity: 'Reader',
          entityId: existing.id,
          channel: ctx.channel,
          before: { code: existing.code, ip: existing.ip, doorNo: existing.doorNo, amenityIds: existing.amenityIds },
          after: { credentialsAffected: credentials.length, revokeQueued },
        },
      });
      return { deleted: true, credentialsAffected: credentials.length, revokeQueued };
    });
  }

  async triggerOpenDoor(ctx: TenantContext, readerId: string, reason: string, now: Date = new Date()) {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      throw new DomainError(
        'OPEN_DOOR_REASON_REQUIRED',
        'Debes indicar el motivo de la apertura remota.',
        422,
      );
    }
    if (trimmedReason.length > OPEN_DOOR_REASON_MAX_LENGTH) {
      throw new DomainError(
        'OPEN_DOOR_REASON_TOO_LONG',
        `El motivo no puede superar ${OPEN_DOOR_REASON_MAX_LENGTH} caracteres.`,
        422,
      );
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      const reader = await tx.reader.findFirst({ where: { id: readerId, tenantId: ctx.tenantId } });
      if (!reader) {
        throw new DomainError('READER_NOT_FOUND', 'Lector no encontrado.', 404);
      }
      // G9: GUARD solo opera lectores de garita; nadie abre un lector sin conexión.
      if (isGuard(ctx) && !reader.isGuardhouse) {
        throw new DomainError('READER_NOT_ALLOWED', 'No tienes permiso para abrir este lector.', 403);
      }
      if (reader.status === 'OFFLINE') {
        throw new DomainError(
          'READER_OFFLINE',
          'El lector está sin conexión. No se envió la orden de apertura.',
          409,
        );
      }
      const cmd = await tx.gatewayCommand.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: reader.id,
          idempotencyKey: `open:${reader.id}:${now.getTime()}`,
          type: 'OPEN_DOOR',
          payload: { doorNo: reader.doorNo, reason: trimmedReason },
          status: 'PENDING',
          expiresAt: new Date(now.getTime() + OPEN_DOOR_TTL_MS),
        },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'READER_REMOTE_OPEN',
          entity: 'Reader',
          entityId: reader.id,
          channel: ctx.channel,
          after: { commandId: cmd.id, reason: trimmedReason },
        },
      });
      return cmd;
    });
  }

  async listGatewayCommands(ctx: TenantContext, limit = 50) {
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.gatewayCommand.findMany({
        // G7/G9: el GUARD solo ve órdenes de apertura de lectores de garita (los UPSERT llevan nombres de residentes).
        where: {
          tenantId: ctx.tenantId,
          ...(isGuard(ctx) ? { type: 'OPEN_DOOR' as const, reader: { isGuardhouse: true } } : {}),
        },
        include: {
          reader: { select: { id: true, code: true, name: true, ip: true } },
          credential: { select: { id: true, employeeNo: true, code: true, syncStatus: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(200, Math.max(1, limit)),
      }),
    );
    if (!isGuard(ctx)) return rows;
    // G7: el GUARD no ve códigos completos (ni en la credencial ni en el payload del comando).
    return rows.map((row) => {
      const payload =
        row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
          ? { ...(row.payload as Record<string, unknown>) }
          : row.payload;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const p = payload as Record<string, unknown>;
        if (typeof p['cardNo'] === 'string') p['cardNo'] = maskCredentialCode(p['cardNo']);
        if (typeof p['employeeNo'] === 'string') p['employeeNo'] = maskCredentialCode(p['employeeNo']);
      }
      return {
        ...row,
        payload,
        credential: row.credential
          ? {
              ...row.credential,
              code: maskCredentialCode(row.credential.code) ?? '',
              employeeNo: maskCredentialCode(row.credential.employeeNo) ?? '',
            }
          : null,
      };
    });
  }

  /** Estado de una orden (la UI hace polling corto tras pedir una apertura remota). */
  async getCommandStatus(ctx: TenantContext, commandId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const cmd = await tx.gatewayCommand.findFirst({
        where: {
          id: commandId,
          tenantId: ctx.tenantId,
          ...(isGuard(ctx) ? { reader: { isGuardhouse: true } } : {}),
        },
      });
      if (!cmd || (isGuard(ctx) && cmd.type !== 'OPEN_DOOR')) {
        throw new DomainError('COMMAND_NOT_FOUND', 'Comando no encontrado.', 404);
      }
      let status = cmd.status;
      let lastError = cmd.lastError;
      if (status === 'PENDING' && cmd.expiresAt && cmd.expiresAt < now) {
        await tx.gatewayCommand.update({
          where: { id: cmd.id },
          data: { status: 'EXPIRED', lastError: 'Orden vencida antes de ser entregada al gateway' },
        });
        status = 'EXPIRED';
        lastError = 'Orden vencida antes de ser entregada al gateway';
      } else if (status === 'PROCESSING' && cmd.type === 'OPEN_DOOR' && cmd.expiresAt && cmd.expiresAt < now) {
        await tx.gatewayCommand.update({
          where: { id: cmd.id },
          data: { status: 'FAILED', lastError: 'Sin confirmación del lector' },
        });
        status = 'FAILED';
        lastError = 'Sin confirmación del lector';
      }
      return {
        id: cmd.id,
        type: cmd.type,
        status,
        lastError,
        expiresAt: cmd.expiresAt?.toISOString() ?? null,
        ackedAt: cmd.ackedAt?.toISOString() ?? null,
      };
    });
  }

  async listAccessEvents(ctx: TenantContext, limit = 50) {
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.accessEvent.findMany({
        where: { tenantId: ctx.tenantId },
        include: {
          reader: { select: { id: true, code: true, name: true } },
        },
        orderBy: { occurredAt: 'desc' },
        take: Math.min(200, Math.max(1, limit)),
      }),
    );
    if (!isGuard(ctx)) return rows;
    return rows.map((row) => ({
      ...row,
      employeeNo: maskCredentialCode(row.employeeNo),
      credentialCode: maskCredentialCode(row.credentialCode),
    }));
  }

  /** Reintenta manualmente la revocación de una credencial cuyo REVOKE falló (G2). */
  async retryCredentialRevocation(ctx: TenantContext, credentialId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const cred = await tx.credential.findFirst({ where: { id: credentialId, tenantId: ctx.tenantId } });
      if (!cred) throw new DomainError('CREDENTIAL_NOT_FOUND', 'Credencial no encontrada.', 404);
      if (cred.syncStatus !== 'REVOKE_PENDING') {
        throw new DomainError(
          'CREDENTIAL_NOT_REVOKING',
          'Solo se puede reintentar la revocación de credenciales con revocación pendiente.',
          422,
        );
      }
      const readers = await tx.reader.findMany({
        where: { tenantId: ctx.tenantId, id: { in: cred.readerIds } },
        select: { id: true },
      });
      const commands = await tx.gatewayCommand.findMany({
        where: { tenantId: ctx.tenantId, credentialId: cred.id, type: 'REVOKE_CREDENTIAL' },
        orderBy: { createdAt: 'desc' },
      });
      let queued = 0;
      for (const reader of readers) {
        const latest = commands.find((c) => c.readerId === reader.id);
        if (latest && (latest.status === 'ACKED' || latest.status === 'PENDING' || latest.status === 'PROCESSING')) {
          continue;
        }
        await tx.gatewayCommand.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: ctx.tenantId,
            readerId: reader.id,
            credentialId: cred.id,
            idempotencyKey: `revoke-retry:${cred.id}:${reader.id}:${now.getTime()}`,
            type: 'REVOKE_CREDENTIAL',
            payload: { employeeNo: cred.employeeNo, cardNo: cred.code },
            status: 'PENDING',
          },
        });
        queued++;
      }
      if (readers.length === 0) {
        await tx.credential.update({ where: { id: cred.id }, data: { syncStatus: 'REVOKED', lastError: null } });
      }
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'CREDENTIAL_REVOKE_RETRIED',
          entity: 'Credential',
          entityId: cred.id,
          channel: ctx.channel,
          after: { queued },
        },
      });
      return { credentialId: cred.id, queued };
    });
  }

  /** Resumen de salud del acceso: gateway, lectores y revocaciones fallidas (G2/G11). */
  async getAccessHealth(ctx: TenantContext, now: Date = new Date()) {
    const thresholdMinutes = gatewayOfflineAlertMinutes();
    return this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, readers, pending, revokeFailed] = await Promise.all([
        tx.tenant.findUnique({ where: { id: ctx.tenantId }, select: { gatewayLastSeenAt: true } }),
        tx.reader.groupBy({ by: ['status'], where: { tenantId: ctx.tenantId }, _count: { _all: true } }),
        tx.gatewayCommand.count({ where: { tenantId: ctx.tenantId, status: 'PENDING' } }),
        tx.gatewayCommand.count({
          where: {
            tenantId: ctx.tenantId,
            type: 'REVOKE_CREDENTIAL',
            status: 'FAILED',
            credential: { syncStatus: 'REVOKE_PENDING' },
          },
        }),
      ]);
      const lastSeen = tenant?.gatewayLastSeenAt ?? null;
      const minutesSinceSeen = lastSeen ? Math.floor((now.getTime() - lastSeen.getTime()) / 60_000) : null;
      const count = (st: string) => readers.find((r) => r.status === st)?._count._all ?? 0;
      return {
        gateway: {
          lastSeenAt: lastSeen?.toISOString() ?? null,
          minutesSinceSeen,
          thresholdMinutes,
          online: minutesSinceSeen !== null && minutesSinceSeen < thresholdMinutes,
        },
        readers: { online: count('ONLINE'), offline: count('OFFLINE'), unknown: count('UNKNOWN') },
        commands: { pending, revokeFailed },
      };
    });
  }

  /**
   * Job periódico: vence órdenes caducadas y alerta (una vez por caída) cuando un gateway lleva
   * más de N minutos sin heartbeat. Marca sus lectores como OFFLINE (G1/G11).
   */
  async runGatewayWatchdogAllTenants(now: Date = new Date()): Promise<{ alerts: number; expired: number }> {
    const thresholdMinutes = gatewayOfflineAlertMinutes();
    const tenants = await this.prisma.tenant.findMany({
      where: { gatewayLastSeenAt: { not: null } },
      select: { id: true, gatewayLastSeenAt: true, gatewayAlertedAt: true },
    });
    let alerts = 0;
    let expired = 0;
    for (const t of tenants) {
      const ctx: TenantContext = { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' };
      await this.prisma.withTenant(ctx, async (tx) => {
        const expiredNow = await tx.gatewayCommand.updateMany({
          where: { tenantId: t.id, status: 'PENDING', expiresAt: { lt: now } },
          data: { status: 'EXPIRED', lastError: 'Orden vencida antes de ser entregada al gateway' },
        });
        expired += expiredNow.count;
        const silentMs = now.getTime() - (t.gatewayLastSeenAt?.getTime() ?? now.getTime());
        if (silentMs < thresholdMinutes * 60_000 || t.gatewayAlertedAt) return;
        await tx.tenant.update({ where: { id: t.id }, data: { gatewayAlertedAt: now } });
        await tx.reader.updateMany({
          where: { tenantId: t.id, status: 'ONLINE' },
          data: { status: 'OFFLINE' },
        });
        await tx.auditLog.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: t.id,
            actorType: 'SYSTEM',
            actorId: 'scheduler',
            action: 'GATEWAY_OFFLINE_ALERT',
            entity: 'Tenant',
            entityId: t.id,
            channel: 'SYSTEM',
            after: { lastSeenAt: t.gatewayLastSeenAt?.toISOString() ?? null, thresholdMinutes },
          },
        });
        this.logger.error(
          JSON.stringify({ event: 'gateway.offline', tenantId: t.id, minutesSilent: Math.floor(silentMs / 60_000) }),
        );
        alerts++;
      });
    }
    return { alerts, expired };
  }

  // --- Edge Gateway Machine-to-Machine Protocol ---

  private async auditSystem(
    tx: Prisma.TransactionClient,
    tenantId: string,
    action: string,
    entity: string,
    entityId: string,
    now: Date,
    data: { before?: Prisma.InputJsonValue; after?: Prisma.InputJsonValue },
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(now.getTime()),
        tenantId,
        actorType: 'SYSTEM',
        actorId: 'edge-gateway',
        action,
        entity,
        entityId,
        channel: 'SYSTEM',
        ...(data.before !== undefined ? { before: data.before } : {}),
        ...(data.after !== undefined ? { after: data.after } : {}),
      },
    });
  }

  async pullGatewayCommands(tenantIdOrCode: string, limit = 20, now: Date = new Date()) {
    const tenantId = await this.resolveTenantId(tenantIdOrCode);
    const ctx: TenantContext = {
      tenantId,
      actorType: 'SYSTEM',
      actorId: 'edge-gateway',
      channel: 'SYSTEM',
    };
    const take = Math.min(50, Math.max(1, limit));

    return this.prisma.withTenant(ctx, async (tx) => {
      // G1: órdenes vencidas nunca se entregan; un OPEN_DOOR entregado y sin ack vencido no se reencola.
      await tx.gatewayCommand.updateMany({
        where: { tenantId, status: 'PENDING', expiresAt: { lt: now } },
        data: { status: 'EXPIRED', lastError: 'Orden vencida antes de ser entregada al gateway' },
      });
      const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);
      await tx.gatewayCommand.updateMany({
        where: {
          tenantId,
          status: 'PROCESSING',
          type: 'OPEN_DOOR',
          OR: [{ expiresAt: { lt: now } }, { expiresAt: null, updatedAt: { lt: staleBefore } }],
        },
        data: { status: 'FAILED', lastError: 'Sin confirmación del lector' },
      });

      // Comandos colgados en PROCESSING > 5 min (el gateway cayó antes del ACK): reencolar o agotar.
      await tx.gatewayCommand.updateMany({
        where: { tenantId, status: 'PROCESSING', type: { not: 'OPEN_DOOR' }, updatedAt: { lt: staleBefore }, attempts: { lt: 5 } },
        data: { status: 'PENDING' },
      });
      const exhausted = await tx.gatewayCommand.findMany({
        where: { tenantId, status: 'PROCESSING', type: { not: 'OPEN_DOOR' }, updatedAt: { lt: staleBefore }, attempts: { gte: 5 } },
        select: { id: true, type: true, credentialId: true },
      });
      for (const ex of exhausted) {
        await tx.gatewayCommand.update({
          where: { id: ex.id },
          data: { status: 'FAILED', lastError: 'Se agotaron los intentos sin confirmación del gateway' },
        });
        if (ex.type === 'REVOKE_CREDENTIAL') {
          await this.reportRevokeFailedFinal(tx, tenantId, ex.id, ex.credentialId, now);
        }
      }

      // G3: no entregar UPSERT de credenciales que ya se están revocando.
      await tx.gatewayCommand.updateMany({
        where: {
          tenantId,
          status: 'PENDING',
          type: 'UPSERT_CREDENTIAL',
          credential: { syncStatus: { in: [...REVOKING_STATUSES] } },
        },
        data: { status: 'EXPIRED', lastError: 'Credencial en revocación' },
      });

      // G4: reclamo atómico; dos pulls concurrentes nunca reciben el mismo comando.
      const claimed = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE gateway_commands
           SET status = 'PROCESSING'::"GatewayCommandStatus",
               attempts = attempts + 1,
               updated_at = ${now}::timestamptz
         WHERE id IN (
           SELECT id FROM gateway_commands
            WHERE tenant_id = ${tenantId}::uuid
              AND status = 'PENDING'::"GatewayCommandStatus"
              AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}::timestamptz)
              AND (expires_at IS NULL OR expires_at > ${now}::timestamptz)
            ORDER BY created_at ASC
            LIMIT ${take}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING id`;
      if (claimed.length === 0) return [];

      const rows = await tx.gatewayCommand.findMany({
        where: { tenantId, id: { in: claimed.map((c) => c.id) } },
        include: {
          reader: {
            select: { id: true, code: true, name: true, protocol: true, ip: true, port: true, doorNo: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      return rows.map((cmd) => {
        const payload = (cmd.payload ?? {}) as Record<string, unknown>;
        const snapshot = payload['readerSnapshot'];
        return {
          id: cmd.id,
          idempotencyKey: cmd.idempotencyKey,
          type: cmd.type,
          payload: cmd.payload,
          reader: cmd.reader ?? (snapshot && typeof snapshot === 'object' ? snapshot : null),
          credentialId: cmd.credentialId,
          expiresAt: cmd.expiresAt?.toISOString() ?? null,
        };
      });
    });
  }

  private async reportRevokeFailedFinal(
    tx: Prisma.TransactionClient,
    tenantId: string,
    commandId: string,
    credentialId: string | null,
    now: Date,
  ): Promise<void> {
    await this.auditSystem(tx, tenantId, 'GATEWAY_REVOKE_FAILED_FINAL', 'GatewayCommand', commandId, now, {
      after: { credentialId, maxAttempts: REVOKE_MAX_ATTEMPTS },
    });
    // Alerta operable desde Cloud Logging (sin PII).
    this.logger.error(
      JSON.stringify({ event: 'gateway.revoke_failed_final', tenantId, commandId, credentialId }),
    );
  }

  async ackGatewayCommand(
    tenantIdOrCode: string,
    commandId: string,
    input: GatewayAckInput,
    now: Date = new Date(),
  ) {
    const tenantId = await this.resolveTenantId(tenantIdOrCode);
    const ctx: TenantContext = {
      tenantId,
      actorType: 'SYSTEM',
      actorId: 'edge-gateway',
      channel: 'SYSTEM',
    };

    return this.prisma.withTenant(ctx, async (tx) => {
      const cmd = await tx.gatewayCommand.findFirst({ where: { id: commandId, tenantId } });
      if (!cmd) {
        throw new DomainError('COMMAND_NOT_FOUND', 'Comando no encontrado.', 404);
      }
      // ACK repetido de un comando ya confirmado: idempotente.
      if (cmd.status === 'ACKED' && input.ok) return cmd;

      const errorText = input.ok ? null : input.error?.slice(0, 500) || 'Error desconocido en lector';

      // G2: un REVOKE fallido se reintenta con backoff hasta REVOKE_MAX_ATTEMPTS.
      let nextStatus: 'ACKED' | 'FAILED' | 'PENDING' = input.ok ? 'ACKED' : 'FAILED';
      let nextAttemptAt: Date | null = null;
      let revokeFinalFailure = false;
      if (!input.ok && cmd.type === 'REVOKE_CREDENTIAL') {
        if (cmd.attempts < REVOKE_MAX_ATTEMPTS) {
          nextStatus = 'PENDING';
          nextAttemptAt = new Date(now.getTime() + revokeBackoffMs(cmd.attempts));
        } else {
          revokeFinalFailure = true;
        }
      }

      const updated = await tx.gatewayCommand.update({
        where: { id: cmd.id },
        data: {
          status: nextStatus,
          lastError: errorText,
          ackedAt: nextStatus === 'PENDING' ? null : now,
          nextAttemptAt,
        },
      });

      if (revokeFinalFailure) {
        await this.reportRevokeFailedFinal(tx, tenantId, cmd.id, cmd.credentialId, now);
      }
      if (cmd.type === 'OPEN_DOOR') {
        await this.auditSystem(tx, tenantId, 'READER_REMOTE_OPEN_RESULT', 'Reader', cmd.readerId ?? cmd.id, now, {
          after: { commandId: cmd.id, ok: input.ok, error: errorText },
        });
      }

      if (cmd.credentialId) {
        const [credential, siblingCommands] = await Promise.all([
          tx.credential.findFirst({
            where: { id: cmd.credentialId, tenantId },
            select: { id: true, syncStatus: true },
          }),
          tx.gatewayCommand.findMany({
            where: { tenantId, credentialId: cmd.credentialId, type: cmd.type, status: { not: 'EXPIRED' } },
            orderBy: { createdAt: 'desc' },
          }),
        ]);

        // Only consider the latest command per reader so resync after a historical failure recovers cleanly.
        const latestByReader = new Map<string, (typeof siblingCommands)[number]>();
        for (const c of siblingCommands) {
          const readerKey = c.readerId ?? c.id;
          if (!latestByReader.has(readerKey)) latestByReader.set(readerKey, c);
        }
        const latestCommands = Array.from(latestByReader.values());

        if (cmd.type === 'UPSERT_CREDENTIAL') {
          // G3: un ACK tardío de UPSERT nunca pisa una credencial en revocación o revocada.
          const revoking =
            credential && (REVOKING_STATUSES as readonly string[]).includes(credential.syncStatus);
          if (credential && !revoking) {
            const anyFailed = latestCommands.some((c) => c.status === 'FAILED');
            const allAcked = latestCommands.length > 0 && latestCommands.every((c) => c.status === 'ACKED');
            await tx.credential.update({
              where: { id: cmd.credentialId },
              data: {
                syncStatus: allAcked ? 'LOADED' : anyFailed ? 'ERROR' : 'PENDING',
                lastError: anyFailed ? updated.lastError : null,
                syncedAt: allAcked ? now : undefined,
              },
            });
          }
        } else if (cmd.type === 'REVOKE_CREDENTIAL' && credential?.syncStatus === 'REVOKE_PENDING') {
          const allAcked = latestCommands.length > 0 && latestCommands.every((c) => c.status === 'ACKED');
          await tx.credential.update({
            where: { id: cmd.credentialId },
            data: {
              syncStatus: allAcked ? 'REVOKED' : 'REVOKE_PENDING',
              lastError: input.ok ? null : updated.lastError,
            },
          });
        }
      }

      return updated;
    });
  }

  async recordGatewayHeartbeat(
    tenantIdOrCode: string,
    input: GatewayHeartbeatInput,
    now: Date = new Date(),
  ) {
    const tenantId = await this.resolveTenantId(tenantIdOrCode);
    const ctx: TenantContext = {
      tenantId,
      actorType: 'SYSTEM',
      actorId: 'edge-gateway',
      channel: 'SYSTEM',
    };

    return this.prisma.withTenant(ctx, async (tx) => {
      // G11: el heartbeat del gateway (incluso sin lectores) alimenta la alerta de silencio.
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { gatewayAlertedAt: true } });
      await tx.tenant.update({
        where: { id: tenantId },
        data: { gatewayLastSeenAt: now, gatewayAlertedAt: null },
      });
      if (tenant?.gatewayAlertedAt) {
        await this.auditSystem(tx, tenantId, 'GATEWAY_RECOVERED', 'Tenant', tenantId, now, {
          after: { alertedAt: tenant.gatewayAlertedAt.toISOString() },
        });
      }

      let updatedCount = 0;
      for (const item of input.readers ?? []) {
        const reader = item.readerId
          ? await tx.reader.findFirst({ where: { id: item.readerId, tenantId } })
          : item.code
            ? await tx.reader.findUnique({ where: { tenantId_code: { tenantId, code: item.code } } })
            : null;
        if (!reader) continue;
        const nextStatus = item.online ? 'ONLINE' : 'OFFLINE';
        await tx.reader.update({
          where: { id: reader.id },
          data: {
            status: nextStatus,
            firmware: item.firmware ?? reader.firmware,
            lastSeenAt: now,
          },
        });
        if (reader.status !== nextStatus) {
          await this.auditSystem(tx, tenantId, 'READER_STATUS_CHANGED', 'Reader', reader.id, now, {
            before: { status: reader.status },
            after: { status: nextStatus },
          });
        }
        updatedCount++;
      }
      return { ok: true, updatedCount, serverTime: now.toISOString() };
    });
  }

  async ingestAccessEvents(
    tenantIdOrCode: string,
    events: GatewayEventInput[],
    now: Date = new Date(),
  ) {
    const tenantId = await this.resolveTenantId(tenantIdOrCode);
    const ctx: TenantContext = {
      tenantId,
      actorType: 'SYSTEM',
      actorId: 'edge-gateway',
      channel: 'SYSTEM',
    };

    return this.prisma.withTenant(ctx, async (tx) => {
      let inserted = 0;
      let duplicates = 0;
      for (const ev of events) {
        const reader = ev.readerId
          ? await tx.reader.findFirst({ where: { id: ev.readerId, tenantId } })
          : ev.readerCode
            ? await tx.reader.findUnique({
                where: { tenantId_code: { tenantId, code: ev.readerCode } },
              })
            : null;

        const credential = ev.credentialCode
          ? await tx.credential.findUnique({
              where: { tenantId_code: { tenantId, code: ev.credentialCode } },
            })
          : ev.employeeNo
            ? await tx.credential.findUnique({
                where: { tenantId_employeeNo: { tenantId, employeeNo: ev.employeeNo } },
              })
            : null;

        const occurredAt = new Date(ev.occurredAt);
        const result = ev.result === 'GRANTED' ? 'GRANTED' : 'DENIED';
        // G5: idempotencia. Sin externalEventId se usa una clave natural determinista.
        const externalEventId =
          ev.externalEventId?.trim() ||
          naturalEventKey({
            reader: reader?.id ?? ev.readerCode ?? ev.readerId ?? null,
            employeeNo: ev.employeeNo ?? null,
            credentialCode: ev.credentialCode ?? null,
            result,
            occurredAtMs: occurredAt.getTime(),
          });

        const created = await tx.accessEvent.createMany({
          data: [
            {
              id: generateUuidV7(now.getTime()),
              tenantId,
              readerId: reader?.id ?? null,
              credentialId: credential?.id ?? null,
              employeeNo: ev.employeeNo ?? credential?.employeeNo ?? null,
              credentialCode: ev.credentialCode ?? credential?.code ?? null,
              result,
              occurredAt,
              externalEventId,
              rawPayload: (ev.rawPayload as Prisma.InputJsonValue | undefined) ?? Prisma.JsonNull,
            },
          ],
          skipDuplicates: true,
        });
        if (created.count > 0) inserted++;
        else duplicates++;
      }
      return { inserted, duplicates };
    });
  }

  /**
   * Unified QR verifier for Garita phone/tablet scanner.
   * Accepts:
   * - Visit QR payloads ("MVISIT:<token>" or ".../passes/visit/<token>")
   * - Reservation QR codes (10-digit card code, employeeNo, or ".../passes/<token>")
   * Records every verification in AccessEvent so Garita scans appear in the access log.
   */
  async verifyQrCode(
    ctx: TenantContext,
    input: { code: string; autoCheckIn?: boolean },
    now: Date = new Date(),
  ): Promise<QrVerificationResult> {
    const parsed = parseScannedQrPayload(input.code);

    if (parsed.kind === 'VISIT_TOKEN') {
      if (!this.visitsService) {
        throw new DomainError('VISITS_UNAVAILABLE', 'El módulo de visitas no está disponible.', 503);
      }
      const result = await this.visitsService.verifyVisitQr(
        ctx,
        parsed.token,
        Boolean(input.autoCheckIn),
        now,
      );
      await this.prisma.withTenant(ctx, async (tx) => {
        await tx.accessEvent.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: ctx.tenantId,
            readerId: null,
            credentialId: null,
            employeeNo: result.unitNumber ? `VISITA ${result.unitNumber}` : 'VISITA',
            credentialCode: 'PASE VISITA', // nunca el nombre del visitante (PII)
            result: result.valid ? 'GRANTED' : 'DENIED',
            occurredAt: now,
            rawPayload: {
              source: 'GARITA_SCANNER',
              kind: 'VISIT',
              status: result.status,
              // V4: a re-scan of a used pass is a DUPLICATE denial, not a success.
              ...(result.warning === 'DUPLICATE_SCAN' ? { reason: 'DUPLICATE' } : {}),
              visitId: result.visitId,
              actorId: ctx.actorId,
            },
          },
        });
      });
      return result;
    }

    // Reservation pass URL or raw credential code / employeeNo
    let credentialIdFromToken: string | null = null;
    if (parsed.kind === 'RESERVATION_TOKEN') {
      const tokenPayload = verifyPassToken(parsed.token, now.getTime(), { allowExpired: true });
      if (!tokenPayload || tokenPayload.tid !== ctx.tenantId) {
        await this.recordGaritaDeniedEvent(ctx, input.code.slice(0, 64), 'NOT_FOUND', now);
        return {
          kind: 'RESERVATION',
          valid: false,
          status: 'NOT_FOUND',
          message: 'Pase QR inválido o perteneciente a otro edificio.',
          reservationId: null,
          unitNumber: null,
          personName: null,
          amenities: [],
          declaredAttendees: null,
          startsAt: null,
          endsAt: null,
          validFrom: null,
          validTo: null,
          employeeNo: null,
          code: null,
          readers: [],
          warning: null,
          entriesCount: null,
          entriesLimit: null,
        };
      }
      credentialIdFromToken = tokenPayload.cid;
    }

    const rawCode = parsed.kind === 'CREDENTIAL_CODE' ? parsed.code.trim() : '';

    return this.prisma.withTenant(ctx, async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: ctx.tenantId },
        select: { timezone: true },
      });
      const tz = tenant?.timezone || 'America/Guayaquil';

      const credential = credentialIdFromToken
        ? await tx.credential.findFirst({
            where: { id: credentialIdFromToken, tenantId: ctx.tenantId },
            include: {
              reservation: {
                include: {
                  unit: { select: { number: true } },
                  person: { select: { fullName: true } },
                  amenities: { include: { amenity: { select: { name: true } } } },
                },
              },
            },
          })
        : await tx.credential.findFirst({
            where: {
              tenantId: ctx.tenantId,
              OR: [{ code: rawCode }, { employeeNo: rawCode.toUpperCase() }],
            },
            include: {
              reservation: {
                include: {
                  unit: { select: { number: true } },
                  person: { select: { fullName: true } },
                  amenities: { include: { amenity: { select: { name: true } } } },
                },
              },
            },
          });

      if (!credential || !credential.reservation) {
        await tx.accessEvent.create({
          data: {
            id: generateUuidV7(now.getTime()),
            tenantId: ctx.tenantId,
            readerId: null,
            credentialId: null,
            employeeNo: null,
            credentialCode: rawCode.slice(0, 64) || null,
            result: 'DENIED',
            occurredAt: now,
            rawPayload: {
              source: 'GARITA_SCANNER',
              kind: 'RESERVATION',
              status: 'NOT_FOUND',
              actorId: ctx.actorId,
            },
          },
        });
        return {
          kind: 'RESERVATION',
          valid: false,
          status: 'NOT_FOUND',
          message: 'Código QR no encontrado en este edificio.',
          reservationId: null,
          unitNumber: null,
          personName: null,
          amenities: [],
          declaredAttendees: null,
          startsAt: null,
          endsAt: null,
          validFrom: null,
          validTo: null,
          employeeNo: null,
          code: null,
          readers: [],
          warning: null,
          entriesCount: null,
          entriesLimit: null,
        };
      }

      const res = credential.reservation;
      const readers =
        credential.readerIds.length > 0
          ? await tx.reader.findMany({
              where: {
                tenantId: ctx.tenantId,
                id: { in: credential.readerIds },
                ...(isGuard(ctx) ? { isGuardhouse: true } : {}),
              },
              select: { id: true, code: true, name: true, status: true },
            })
          : [];

      const isRevoked =
        credential.syncStatus === 'REVOKED' ||
        credential.syncStatus === 'REVOKE_PENDING' ||
        res.status === 'CANCELLED' ||
        res.status === 'EXPIRED';

      let status: ReservationQrStatus = 'GRANTED';
      let valid = true;
      let message = 'Acceso autorizado para esta reserva.';

      if (isRevoked) {
        status = 'REVOKED';
        valid = false;
        message = 'Este pase fue revocado o la reserva fue cancelada.';
      } else if (now < credential.validFrom) {
        const { timeText } = formatDateTimeEc(credential.validFrom, tz);
        status = 'TOO_EARLY';
        valid = false;
        message = `Aún fuera de horario. Acceso habilitado desde las ${timeText}.`;
      } else if (now > credential.validTo) {
        status = 'EXPIRED';
        valid = false;
        message = 'El horario de esta reserva ya finalizó.';
      }

      // G8: ingresos ya registrados contra los asistentes declarados (o maxOpens). Es un aviso, no bloquea.
      let warning: 'OVER_CAPACITY' | null = null;
      let entriesCount: number | null = null;
      const entriesLimit: number | null = credential.maxOpens ?? res.declaredAttendees ?? null;
      if (valid) {
        entriesCount = await tx.accessEvent.count({
          where: { tenantId: ctx.tenantId, credentialId: credential.id, result: 'GRANTED' },
        });
        if (entriesLimit !== null && entriesCount >= entriesLimit) {
          warning = 'OVER_CAPACITY';
          message = `Atención: ya ingresaron ${entriesCount} de ${entriesLimit} personas autorizadas. Confirma con el residente antes de permitir más ingresos.`;
        }
      }

      await tx.accessEvent.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: null,
          credentialId: credential.id,
          employeeNo: credential.employeeNo,
          credentialCode: credential.code,
          result: valid ? 'GRANTED' : 'DENIED',
          occurredAt: now,
          rawPayload: {
            source: 'GARITA_SCANNER',
            kind: 'RESERVATION',
            status,
            reservationId: res.id,
            actorId: ctx.actorId,
            ...(warning ? { warning, entriesCount, entriesLimit } : {}),
          },
        },
      });

      return {
        kind: 'RESERVATION',
        valid,
        status,
        message,
        reservationId: res.id,
        unitNumber: res.unit?.number ?? null,
        personName: res.person?.fullName ?? null,
        amenities: res.amenities.map((a) => a.amenity.name),
        declaredAttendees: res.declaredAttendees,
        startsAt: res.startsAt.toISOString(),
        endsAt: res.endsAt.toISOString(),
        validFrom: credential.validFrom.toISOString(),
        validTo: credential.validTo.toISOString(),
        employeeNo: isGuard(ctx) ? maskCredentialCode(credential.employeeNo) : credential.employeeNo,
        code: isGuard(ctx) ? maskCredentialCode(credential.code) : credential.code,
        readers,
        warning,
        entriesCount,
        entriesLimit,
      };
    });
  }

  private async recordGaritaDeniedEvent(
    ctx: TenantContext,
    code: string,
    status: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.accessEvent.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          readerId: null,
          credentialId: null,
          employeeNo: null,
          credentialCode: code || null,
          result: 'DENIED',
          occurredAt: now,
          rawPayload: {
            source: 'GARITA_SCANNER',
            kind: 'RESERVATION',
            status,
            actorId: ctx.actorId,
          },
        },
      });
    });
  }
}
