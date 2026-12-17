import { DomainError, type AmenityReservationPolicy, type TenantContext } from '@mouvai/domain';
import { evaluateCancellation, resolveAmenityPolicy, zonedLocalToUtc } from '@mouvai/rules';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { AccessService } from '../access/access.service.js';
import type { ReservationsService } from '../reservations/reservations.service.js';
import type { ConversationTools, DirectOutboundMessage, InteractiveButtonOption, ToolDefinition } from './conversation-agent.js';
import type { ConversationStateService } from './conversation-state.service.js';
import type { WhatsAppSender } from './whatsapp-client.js';

const DEFAULT_TIMEZONE = 'America/Guayaquil';
const PENDING_TTL_MS = 15 * 60_000;
const MAX_SLOT_MINUTES = 24 * 60;

export interface Resident {
  tenantId: string;
  waId: string;
  phoneNumberId: string;
  personId: string;
  unitId: string;
  fullName: string;
  timezone?: string;
}

interface PendingBooking {
  amenityIds: string[];
  amenityName: string;
  startsAt: string;
  endsAt: string;
  declaredAttendees: number;
  /** Inbound message id that produced the proposal: confirmation must come in a later message. */
  proposedInTurn: string;
  createdAt: number;
  /** Cleaning/extra charge in cents, shown before the yes and posted to the unit account on confirmation. */
  totalCents: number;
}

/** Per-resident proposals waiting for a yes. In memory on purpose: a restart drops pending proposals. */
export interface PendingCancel {
  reservationId: string;
  label: string;
  proposedInTurn: string;
  createdAt: number;
}

export interface PendingModify {
  reservationId: string;
  amenityIds: string[];
  amenityName: string;
  startsAt: string;
  endsAt: string;
  declaredAttendees: number;
  label: string;
  proposedInTurn: string;
  createdAt: number;
}

export class PendingBookingStore {
  private readonly items = new Map<string, PendingBooking>();
  private readonly cancels = new Map<string, PendingCancel>();
  private readonly modifies = new Map<string, PendingModify>();

  private key(tenantId: string, waId: string): string {
    return `${tenantId}:${waId}`;
  }

  set(tenantId: string, waId: string, booking: PendingBooking): void {
    this.items.set(this.key(tenantId, waId), booking);
  }

  get(tenantId: string, waId: string, now = Date.now()): PendingBooking | undefined {
    const item = this.items.get(this.key(tenantId, waId));
    if (!item) return undefined;
    if (now - item.createdAt > PENDING_TTL_MS) {
      this.items.delete(this.key(tenantId, waId));
      return undefined;
    }
    return item;
  }

  clear(tenantId: string, waId: string): void {
    this.items.delete(this.key(tenantId, waId));
  }

  setCancel(tenantId: string, waId: string, cancel: PendingCancel): void {
    this.cancels.set(this.key(tenantId, waId), cancel);
  }

  getCancel(tenantId: string, waId: string, now = Date.now()): PendingCancel | undefined {
    const item = this.cancels.get(this.key(tenantId, waId));
    if (!item) return undefined;
    if (now - item.createdAt > PENDING_TTL_MS) {
      this.cancels.delete(this.key(tenantId, waId));
      return undefined;
    }
    return item;
  }

  clearCancel(tenantId: string, waId: string): void {
    this.cancels.delete(this.key(tenantId, waId));
  }

  setModify(tenantId: string, waId: string, modify: PendingModify): void {
    this.modifies.set(this.key(tenantId, waId), modify);
  }

  getModify(tenantId: string, waId: string, now = Date.now()): PendingModify | undefined {
    const item = this.modifies.get(this.key(tenantId, waId));
    if (!item) return undefined;
    if (now - item.createdAt > PENDING_TTL_MS) {
      this.modifies.delete(this.key(tenantId, waId));
      return undefined;
    }
    return item;
  }

  clearModify(tenantId: string, waId: string): void {
    this.modifies.delete(this.key(tenantId, waId));
  }
}

interface ReservationToolDeps {
  prisma: PrismaService;
  reservations: ReservationsService;
  access: AccessService;
  sender: WhatsAppSender;
  pending: PendingBookingStore;
  state?: ConversationStateService;
  now?: () => Date;
}

export const RESERVATION_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'list_my_reservations',
    description:
      'Lista las reservas próximas del residente con su referencia interna (ref). La referencia es para usar en otras herramientas: no la muestres al residente.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_cancellation',
    description:
      'Prepara la cancelación de una reserva del residente para que la confirme. No cancela nada todavía. Usa la ref de list_my_reservations.',
    input_schema: {
      type: 'object',
      properties: { reservation_ref: { type: 'string', description: 'Referencia interna de la reserva.' } },
      required: ['reservation_ref'],
    },
  },
  {
    name: 'propose_modification',
    description:
      'Prepara la modificación de fecha, horario o asistentes de una reserva existente para que el residente confirme. No modifica nada todavía. Usa la ref de list_my_reservations.',
    input_schema: {
      type: 'object',
      properties: {
        reservation_ref: { type: 'string', description: 'Referencia interna de la reserva.' },
        date: { type: 'string', description: 'Nueva fecha YYYY-MM-DD.' },
        start_time: { type: 'string', description: 'Nueva hora de inicio HH:MM (24 h).' },
        duration_minutes: { type: 'integer', description: 'Nueva duración en minutos.' },
        amenity_code: { type: 'string', description: 'Opcional: nuevo código de área si cambia.' },
        amenity_codes: { type: 'array', items: { type: 'string' }, description: 'Opcional: lista de códigos si cambia a combo.' },
        declared_attendees: { type: 'integer', description: 'Opcional: número de asistentes.' },
      },
      required: ['reservation_ref', 'date', 'start_time', 'duration_minutes'],
    },
  },
  {
    name: 'resend_pass',
    description:
      'Reenvía por WhatsApp el pase QR de una reserva confirmada del residente. Usa la ref de list_my_reservations.',
    input_schema: {
      type: 'object',
      properties: { reservation_ref: { type: 'string', description: 'Referencia interna de la reserva.' } },
      required: ['reservation_ref'],
    },
  },
  {
    name: 'check_availability',
    description:
      'Consulta si una o más áreas comunes están libres en una fecha y horario. No reserva nada. Usa fecha YYYY-MM-DD y hora de inicio HH:MM en hora local del edificio.',
    input_schema: {
      type: 'object',
      properties: {
        amenity_code: { type: 'string', description: 'Código del área, por ejemplo GYM o COWORKING.' },
        amenity_codes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Opcional: lista de códigos de áreas cuando el residente solicita un combo.',
        },
        date: { type: 'string', description: 'Fecha YYYY-MM-DD.' },
        start_time: { type: 'string', description: 'Hora de inicio HH:MM (24 h).' },
        duration_minutes: { type: 'integer', description: 'Duración en minutos (debe respetar el máximo del área).' },
        declared_attendees: { type: 'integer', description: 'Número total de asistentes (opcional, por defecto 1).' },
      },
      required: ['date', 'start_time', 'duration_minutes'],
    },
  },
  {
    name: 'propose_booking',
    description:
      'Prepara una reserva (de una o más áreas en combo) para que el residente la confirme. Verifica disponibilidad y reglas pero NO reserva. Úsala cuando el residente pide reservar; luego pídele que confirme.',
    input_schema: {
      type: 'object',
      properties: {
        amenity_code: { type: 'string' },
        amenity_codes: { type: 'array', items: { type: 'string' } },
        date: { type: 'string' },
        start_time: { type: 'string' },
        duration_minutes: { type: 'integer' },
        declared_attendees: { type: 'integer' },
      },
      required: ['date', 'start_time', 'duration_minutes'],
    },
  },
  {
    name: 'confirm_booking',
    description:
      'Crea la reserva propuesta y envía el pase QR por WhatsApp. Úsala SOLO si el residente aceptó explícitamente la última propuesta en su último mensaje. No tiene parámetros.',
    input_schema: { type: 'object', properties: {} },
  },
];

interface SlotInput {
  amenity_codes: string[];
  date: string;
  start_time: string;
  duration_minutes: number;
  declared_attendees: number;
}

function parseSlot(
  input: unknown,
  now: Date,
  timezone: string,
): { ok: true; slot: SlotInput; startsAt: string; endsAt: string } | { ok: false; message: string } {
  const i = input as {
    amenity_code?: unknown;
    amenity_codes?: unknown;
    date?: unknown;
    start_time?: unknown;
    duration_minutes?: unknown;
    declared_attendees?: unknown;
  } | null;

  const codesRaw: string[] = [];
  if (Array.isArray(i?.amenity_codes)) {
    for (const c of i.amenity_codes) {
      if (typeof c === 'string' && c.trim()) codesRaw.push(c.trim().toUpperCase());
    }
  }
  if (typeof i?.amenity_code === 'string' && i.amenity_code.trim()) {
    codesRaw.push(i.amenity_code.trim().toUpperCase());
  }
  const amenityCodes = Array.from(new Set(codesRaw));
  if (amenityCodes.length === 0) {
    return { ok: false, message: 'Falta el área (amenity_code).' };
  }
  if (typeof i?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(i.date)) {
    return { ok: false, message: 'La fecha debe tener formato YYYY-MM-DD.' };
  }
  if (typeof i?.start_time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(i.start_time)) {
    return { ok: false, message: 'La hora debe tener formato HH:MM.' };
  }
  const dur = i.duration_minutes;
  if (typeof dur !== 'number' || !Number.isInteger(dur) || dur <= 0 || dur > MAX_SLOT_MINUTES) {
    return { ok: false, message: 'La duración debe ser un número entero de minutos mayor a 0.' };
  }
  const attendeesRaw = i.declared_attendees;
  const declaredAttendees =
    attendeesRaw === undefined || attendeesRaw === null ? 1 : Number(attendeesRaw);
  if (!Number.isInteger(declaredAttendees) || declaredAttendees < 1) {
    return { ok: false, message: 'El número de asistentes debe ser al menos 1.' };
  }
  const start = zonedLocalToUtc(i.date, i.start_time, timezone);
  if (Number.isNaN(start.getTime())) return { ok: false, message: 'La fecha u hora no es válida.' };
  if (start.getTime() <= now.getTime()) return { ok: false, message: 'Ese horario ya pasó. Indica otra fecha u hora.' };
  const end = new Date(start.getTime() + dur * 60_000);
  return {
    ok: true,
    slot: {
      amenity_codes: amenityCodes,
      date: i.date,
      start_time: i.start_time,
      duration_minutes: dur,
      declared_attendees: declaredAttendees,
    },
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
  };
}

function usd(cents: number): string {
  return `USD ${(cents / 100).toFixed(2)}`;
}

/** Cost sentence for proposals: the charge is a payable balance of the unit (ADR-0008). */
function costLine(totalCents: number): string {
  if (totalCents <= 0) return '';
  return ` Costo de limpieza: ${usd(totalCents)}, que se agrega como cuenta por pagar de tu unidad.`;
}

/** Building bank accounts as plain text; the stored shape is free-form JSON. */
export function formatBankAccounts(accounts: unknown): string {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return 'Administración te enviará los datos para pagar.';
  }
  const lines = accounts.map((a) =>
    Object.values(a as Record<string, unknown>)
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
      .join(' · '),
  );
  return `Cuentas del edificio: ${lines.filter(Boolean).join(' | ')}.`;
}

function formatTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('es-EC', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

/** "miércoles 2 de diciembre, 18:00 a 19:00" in the building's local time. */
function formatWhen(startsAt: string, endsAt: string, timeZone: string): string {
  const day = new Intl.DateTimeFormat('es-EC', { timeZone, weekday: 'long', day: 'numeric', month: 'long' });
  const hour = new Intl.DateTimeFormat('es-EC', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  const start = new Date(startsAt);
  return `${day.format(start)}, ${hour.format(start)} a ${hour.format(new Date(endsAt))}`;
}

function formatSlot(slot: SlotInput, amenityName: string): string {
  return `${amenityName} el ${slot.date} de ${slot.start_time} durante ${slot.duration_minutes} minutos`;
}

/**
 * Tools the agent can use for one resident. Every rule that matters (availability, the
 * confirmation gate, the resident's own unit) is enforced here, not by the model.
 */
export function createReservationTools(deps: ReservationToolDeps, resident: Resident, turnId: string): ConversationTools {
  const now = () => (deps.now ? deps.now() : new Date());
  const timeZone = resident.timezone || DEFAULT_TIMEZONE;
  const ctx: TenantContext = { tenantId: resident.tenantId, actorType: 'PERSON', actorId: resident.personId, channel: 'WHATSAPP' };
  const firstName = resident.fullName.trim().split(/\s+/)[0] || '';
  let directOutbound: DirectOutboundMessage | null = null;
  let replyButtons: InteractiveButtonOption[] | null = null;

  async function findAmenities(codes: string[]): Promise<{ found: Array<{ id: string; name: string }>; missing: string[] }> {
    return deps.prisma.withTenant(ctx, async (tx) => {
      const found: Array<{ id: string; name: string }> = [];
      const missing: string[] = [];
      for (const code of codes) {
        const amenity = await tx.amenity.findFirst({
          where: { tenantId: resident.tenantId, code },
          select: { id: true, name: true },
        });
        if (amenity) found.push(amenity);
        else missing.push(code);
      }
      return { found, missing };
    });
  }

  async function checkSlot(
    slot: SlotInput,
    startsAt: string,
    endsAt: string,
    amenityIds: string[],
  ): Promise<{ problem: string | null; totalCents: number }> {
    const result = await deps.reservations.simulate(ctx, {
      unitId: resident.unitId,
      personId: resident.personId,
      amenityIds,
      startsAt,
      endsAt,
      declaredAttendees: slot.declared_attendees,
    }, now());
    if (!result.ok) return { problem: result.message, totalCents: 0 };
    return { problem: null, totalCents: result.totalCents };
  }

  /** Charge posted to the unit account plus how to pay (building bank accounts). */
  async function paymentNote(totalCents: number): Promise<string> {
    if (totalCents <= 0) return '';
    const tenant = await deps.prisma.tenant.findUnique({
      where: { id: resident.tenantId },
      select: { bankAccounts: true },
    });
    return ` Se agregó ${usd(totalCents)} a la cuenta de tu unidad. ${formatBankAccounts(tenant?.bankAccounts)}`;
  }

  async function run(name: string, input: unknown): Promise<string> {
    if (name === 'check_availability') {
      const parsed = parseSlot(input, now(), timeZone);
      if (!parsed.ok) return parsed.message;
      const { found, missing } = await findAmenities(parsed.slot.amenity_codes);
      if (missing.length > 0) return `No existe el área ${missing.join(', ')}.`;
      const amenityName = found.map((a) => a.name).join(' + ');
      const { problem, totalCents } = await checkSlot(
        parsed.slot,
        parsed.startsAt,
        parsed.endsAt,
        found.map((a) => a.id),
      );
      return problem ?? `Disponible: ${formatSlot(parsed.slot, amenityName)}.${costLine(totalCents)}`;
    }

    if (name === 'propose_booking') {
      const parsed = parseSlot(input, now(), timeZone);
      if (!parsed.ok) return parsed.message;
      const { found, missing } = await findAmenities(parsed.slot.amenity_codes);
      if (missing.length > 0) return `No existe el área ${missing.join(', ')}.`;
      const amenityIds = found.map((a) => a.id);
      const amenityName = found.map((a) => a.name).join(' + ');
      const { problem, totalCents } = await checkSlot(parsed.slot, parsed.startsAt, parsed.endsAt, amenityIds);
      if (problem) return problem;
      const proposal: PendingBooking = {
        amenityIds,
        amenityName,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        declaredAttendees: parsed.slot.declared_attendees,
        proposedInTurn: turnId,
        createdAt: Date.now(),
        totalCents,
      };
      deps.pending.set(resident.tenantId, resident.waId, proposal);
      await deps.state?.setPending(
        resident.tenantId,
        resident.waId,
        { kind: 'booking', proposedInTurn: turnId, payload: proposal as unknown as Record<string, unknown> },
        PENDING_TTL_MS,
        now(),
      );
      return `Propuesta lista: ${formatSlot(parsed.slot, amenityName)}.${costLine(totalCents)} Pide al residente que responda sí para confirmar. No está reservado todavía.`;
    }

    if (name === 'confirm_booking') {
      let pending = deps.pending.get(resident.tenantId, resident.waId);
      if (!pending && deps.state) {
        const persisted = await deps.state.getPending(resident.tenantId, resident.waId, now());
        if (persisted?.kind === 'booking') {
          pending = persisted.payload as unknown as PendingBooking;
        }
      }
      if (!pending) return 'No hay una propuesta pendiente. Primero usa propose_booking.';
      if (pending.proposedInTurn === turnId) {
        return 'La propuesta fue en este mismo mensaje. Pide al residente que confirme en su siguiente mensaje.';
      }
      let created: { id: string; status: string; holdExpiresAt: Date | null };
      try {
        created = await deps.reservations.create(ctx, {
          unitId: resident.unitId,
          personId: resident.personId,
          amenityIds: pending.amenityIds,
          startsAt: pending.startsAt,
          endsAt: pending.endsAt,
          declaredAttendees: pending.declaredAttendees,
          idempotencyKey: `wa-confirm-${turnId}`,
        }, now());
      } catch (err) {
        // The proposal is spent either way; a rejected slot must be reported, not retried blindly.
        deps.pending.clear(resident.tenantId, resident.waId);
        await deps.state?.clearPending(resident.tenantId, resident.waId);
        if (err instanceof DomainError) {
          return `No se pudo confirmar la reserva: ${err.message} Ofrece otro horario si el residente quiere.`;
        }
        throw err;
      }
      deps.pending.clear(resident.tenantId, resident.waId);
      await deps.state?.clearPending(resident.tenantId, resident.waId);

      if (created.status === 'PENDING_APPROVAL') {
        return (
          `Solicitud enviada para aprobación de administración: ${pending.amenityName}, ` +
          `${formatWhen(pending.startsAt, pending.endsAt, timeZone)}.` +
          (pending.totalCents > 0 ? ` Monto estimado: ${usd(pending.totalCents)}.` : '') +
          ' Te avisaremos apenas sea aprobada.'
        );
      }

      if (created.status !== 'CONFIRMED') {
        // Pending payment (ADR-0008 off): tell the resident what to pay, where, and by when.
        const tenant = await deps.prisma.tenant.findUnique({
          where: { id: resident.tenantId },
          select: { bankAccounts: true },
        });
        const deadline = created.holdExpiresAt ? ` Plazo: ${formatTime(created.holdExpiresAt, timeZone)}.` : '';
        return (
          `Reserva pendiente de pago: ${pending.amenityName}, ${formatWhen(pending.startsAt, pending.endsAt, timeZone)}. ` +
          `Debes pagar ${usd(pending.totalCents)}. ${formatBankAccounts(tenant?.bankAccounts)}${deadline} ` +
          'Envía aquí la foto del comprobante para registrarlo.'
        );
      }
      const when = formatWhen(pending.startsAt, pending.endsAt, timeZone);
      const note = await paymentNote(pending.totalCents);
      // The reservation already exists: from here on, failures degrade to text and never fail the job.
      let passUrl: string | undefined;
      try {
        const ticket = await deps.access.getReservationTicket(ctx, created.id);
        passUrl = ticket.passUrl;
        const base64 = ticket.qrDataUrl.split(',')[1];
        if (!base64) throw new Error('el ticket no trae imagen QR');
        const mediaId = await deps.sender.uploadImage(resident.phoneNumberId, Buffer.from(base64, 'base64'));
        const greeting = firstName ? `¡Listo, ${firstName}! ` : '¡Listo! ';
        const caption = `${greeting}Reserva confirmada: ${pending.amenityName}, ${when}. Presenta este código QR en el lector del área.${note}`;
        const imageId = await deps.sender.sendImage({
          phoneNumberId: resident.phoneNumberId,
          to: resident.waId,
          mediaId,
          caption,
        });
        // Consolidate into 1 Meta message when preempt() handled the confirmation.
        directOutbound = { id: imageId, messageType: 'image', bodyText: caption };
        return `Reserva confirmada: ${pending.amenityName}, ${when}. El pase QR fue enviado por WhatsApp.${note}`;
      } catch (err) {
        console.warn(JSON.stringify({ event: 'wa.qr_fallback', reason: err instanceof Error ? err.name : 'unknown' }));
        return passUrl
          ? `Reserva confirmada: ${pending.amenityName}, ${when}. No pude enviarte la imagen del QR; abre tu pase aquí: ${passUrl}.${note}`
          : `Reserva confirmada: ${pending.amenityName}, ${when}. No pude enviarte el QR; administración te lo hará llegar.${note}`;
      }
    }

    if (name === 'list_my_reservations') {
      const rows = await listUpcoming();
      if (rows.length === 0) return 'No tiene reservas próximas.';
      return rows
        .map((r) => {
          const st =
            r.status === 'CONFIRMED'
              ? 'confirmada'
              : r.status === 'PENDING_APPROVAL'
                ? 'pendiente de aprobación'
                : 'pendiente de pago';
          return `- ${r.amenityName}, ${formatWhen(r.startsAt.toISOString(), r.endsAt.toISOString(), timeZone)} (${st}) ref=${r.id}`;
        })
        .join('\n');
    }

    if (name === 'propose_modification') {
      const ref = refOf(input);
      if (!ref) return 'Falta la referencia de la reserva.';
      const row = await findOwnReservation(ref);
      if (!row) return 'No encontré esa reserva entre las del residente.';
      if (row.startsAt.getTime() <= now().getTime()) return 'Esa reserva ya ocurrió y no se puede modificar.';

      const raw = (input ?? {}) as Record<string, unknown>;
      const date = typeof raw['date'] === 'string' ? raw['date'].trim() : '';
      const startTime = typeof raw['start_time'] === 'string' ? raw['start_time'].trim() : '';
      const dur = Number(raw['duration_minutes']);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) {
        return 'La nueva fecha debe ser YYYY-MM-DD y la hora HH:MM.';
      }
      if (!Number.isInteger(dur) || dur <= 0 || dur > MAX_SLOT_MINUTES) {
        return 'La duración debe ser un número entero de minutos mayor a 0.';
      }
      const start = zonedLocalToUtc(date, startTime, timeZone);
      if (Number.isNaN(start.getTime()) || start.getTime() <= now().getTime()) {
        return 'Ese nuevo horario ya pasó o no es válido.';
      }
      const end = new Date(start.getTime() + dur * 60_000);

      let amenityIds = row.amenityIds ?? [];
      let amenityName = row.amenityName;
      const requestedCodes: string[] = [];
      if (Array.isArray(raw['amenity_codes'])) {
        for (const c of raw['amenity_codes']) {
          if (typeof c === 'string' && c.trim()) requestedCodes.push(c.trim().toUpperCase());
        }
      }
      if (typeof raw['amenity_code'] === 'string' && raw['amenity_code'].trim()) {
        requestedCodes.push(raw['amenity_code'].trim().toUpperCase());
      }
      if (requestedCodes.length > 0) {
        const { found, missing } = await findAmenities(Array.from(new Set(requestedCodes)));
        if (missing.length > 0) return `No existe el área ${missing.join(', ')}.`;
        amenityIds = found.map((a) => a.id);
        amenityName = found.map((a) => a.name).join(' + ');
      }
      if (amenityIds.length === 0) {
        return 'No pude identificar las áreas de la reserva original.';
      }
      const attendees =
        raw['declared_attendees'] !== undefined && raw['declared_attendees'] !== null
          ? Number(raw['declared_attendees'])
          : (row.declaredAttendees ?? 1);
      if (!Number.isInteger(attendees) || attendees < 1) {
        return 'El número de asistentes debe ser al menos 1.';
      }

      const sim = await deps.reservations.simulate(
        ctx,
        {
          unitId: resident.unitId,
          personId: resident.personId,
          amenityIds,
          startsAt: start.toISOString(),
          endsAt: end.toISOString(),
          declaredAttendees: attendees,
          excludeReservationId: row.id,
        },
        now(),
      );
      if (!sim.ok) return sim.message;

      const label = `${amenityName}, ${formatWhen(start.toISOString(), end.toISOString(), timeZone)}`;
      const modProposal: PendingModify = {
        reservationId: row.id,
        amenityIds,
        amenityName,
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        declaredAttendees: attendees,
        label,
        proposedInTurn: turnId,
        createdAt: Date.now(),
      };
      deps.pending.setModify(resident.tenantId, resident.waId, modProposal);
      await deps.state?.setPending(
        resident.tenantId,
        resident.waId,
        { kind: 'modify_booking', proposedInTurn: turnId, payload: modProposal as unknown as Record<string, unknown> },
        PENDING_TTL_MS,
        now(),
      );
      return `Propuesta de modificar reserva a: ${label}.${costLine(sim.totalCents)} Pide al residente que confirme para aplicar el cambio. Todavía no está modificada.`;
    }

    if (name === 'propose_cancellation') {
      const ref = refOf(input);
      if (!ref) return 'Falta la referencia de la reserva.';
      const row = await findOwnReservation(ref);
      if (!row) return 'No encontré esa reserva entre las del residente.';
      if (row.startsAt.getTime() <= now().getTime()) return 'Esa reserva ya ocurrió y no se puede cancelar.';
      const { settingsRow, amenityRows } = await deps.prisma.withTenant(ctx, async (tx) => {
        const s = tx.tenantSettings?.findUnique
          ? await tx.tenantSettings.findUnique({
              where: { tenantId: resident.tenantId },
              select: {
                cancellationPolicy: true,
                defaultReservationPolicy: true,
                generalAdvanceHours: true,
                shortNoticeAdvanceMinutes: true,
                depositRequiredCents: true,
                confirmWithCleaningCharge: true,
              },
            })
          : null;
        const ams =
          row.amenityIds.length > 0 && tx.amenity?.findMany
            ? await tx.amenity.findMany({
                where: { tenantId: resident.tenantId, id: { in: row.amenityIds } },
                select: {
                  id: true,
                  code: true,
                  name: true,
                  mode: true,
                  capacity: true,
                  maxDurationMinutes: true,
                  advancePolicy: true,
                  cleaningFeeCents: true,
                  requiresDeposit: true,
                  appliesGuestQuota: true,
                  reservationPolicy: true,
                },
              })
            : [];
        return { settingsRow: s, amenityRows: ams };
      });

      let lateFeeCents = 0;
      let cancelNote = '';
      if (amenityRows.length > 0 && settingsRow) {
        const tenantDefault = (settingsRow.defaultReservationPolicy ?? null) as AmenityReservationPolicy | null;
        const legacyCancel = settingsRow.cancellationPolicy as
          | { minHoursBefore?: number; cleaningFeeHandling?: 'NON_REFUNDABLE' | 'REFUNDABLE' | 'CREDIT' }
          | null;
        const ruleSettings = {
          depositRequiredCents: settingsRow.depositRequiredCents ?? 0,
          arrearsToleranceMonths: 0,
          extraGuestDeclaredCents: 0,
          generalAdvanceHours: settingsRow.generalAdvanceHours ?? 24,
          shortNoticeAdvanceMinutes: settingsRow.shortNoticeAdvanceMinutes ?? 60,
          confirmWithCleaningCharge: settingsRow.confirmWithCleaningCharge ?? false,
          cancellationPolicy: legacyCancel,
          defaultReservationPolicy: tenantDefault,
        };
        const policies = amenityRows.map((am) =>
          resolveAmenityPolicy(ruleSettings, {
            id: am.id,
            code: am.code,
            name: am.name,
            mode: am.mode as 'EXCLUSIVE' | 'SHARED' | 'FREE_USE',
            capacity: am.capacity,
            maxDurationMinutes: am.maxDurationMinutes,
            advancePolicy: am.advancePolicy as 'GENERAL' | 'SHORT_NOTICE_ALLOWED',
            schedule: null,
            frequency: null,
            appliesGuestQuota: am.appliesGuestQuota,
            requiresDeposit: am.requiresDeposit,
            cleaningFeeCents: am.cleaningFeeCents,
            reservationPolicy: (am.reservationPolicy ?? null) as AmenityReservationPolicy | null,
          }),
        );
        const evalCancel = evaluateCancellation({
          now: now(),
          reservationStartsAt: row.startsAt,
          policies,
          actorIsAdmin: false,
        });
        if (!evalCancel.ok) {
          return `Las reservas solo pueden cancelarse con al menos ${evalCancel.minHoursBefore} horas de anticipación. Informa al residente que administración puede revisar el caso.`;
        }
        if (evalCancel.outsidePolicy && evalCancel.lateFeeCents > 0) {
          lateFeeCents = evalCancel.lateFeeCents;
        }
      } else {
        const minHours = (settingsRow?.cancellationPolicy as { minHoursBefore?: unknown } | null)?.minHoursBefore;
        const hoursLeft = (row.startsAt.getTime() - now().getTime()) / 3_600_000;
        if (typeof minHours === 'number' && minHours > 0 && hoursLeft < minHours) {
          return `Las reservas solo pueden cancelarse con al menos ${minHours} horas de anticipación. Informa al residente que administración puede revisar el caso.`;
        }
      }

      if (lateFeeCents > 0) {
        cancelNote = ` Aviso: esta cancelación está fuera del plazo gratuito y generará un cargo por cancelación tardía de ${usd(lateFeeCents)}.`;
      }

      const label = `${row.amenityName}, ${formatWhen(row.startsAt.toISOString(), row.endsAt.toISOString(), timeZone)}`;
      const cancelProposal: PendingCancel = {
        reservationId: row.id,
        label,
        proposedInTurn: turnId,
        createdAt: Date.now(),
      };
      deps.pending.setCancel(resident.tenantId, resident.waId, cancelProposal);
      await deps.state?.setPending(
        resident.tenantId,
        resident.waId,
        { kind: 'cancel_booking', proposedInTurn: turnId, payload: cancelProposal as unknown as Record<string, unknown> },
        PENDING_TTL_MS,
        now(),
      );
      return `Propuesta de cancelar: ${label}.${cancelNote} Pide al residente que responda sí para cancelarla o no para conservarla. Todavía no está cancelada.`;
    }

    if (name === 'resend_pass') {
      const ref = refOf(input);
      if (!ref) return 'Falta la referencia de la reserva.';
      const row = await findOwnReservation(ref);
      if (!row) return 'No encontré esa reserva entre las del residente.';
      if (row.status !== 'CONFIRMED') return 'Solo se puede reenviar el pase de una reserva confirmada.';
      await sendPass(row.id, row.amenityName, formatWhen(row.startsAt.toISOString(), row.endsAt.toISOString(), timeZone));
      return `Pase reenviado por WhatsApp: ${row.amenityName}.`;
    }

    return `Herramienta desconocida: ${name}.`;
  }

  /**
   * Classifies a reply to a pending proposal. Only clear yes/no answers are decided here; anything
   * that changes the proposal ("a las 7", "mejor el domingo") goes to the model.
   */
  function classifyAnswer(text: string): 'yes' | 'no' | null {
    const words = text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    if (words.length === 0) return null;
    const change = ['hora', 'horas', 'mejor', 'cambio', 'cambia', 'cambiar', 'dia', 'manana', 'pasado', 'a', 'las', 'con', 'para'];
    if (words.some((w) => /^\d/.test(w)) || words.some((w) => change.includes(w))) return null;
    const yes = [
      'si', 'sip', 'confirmo', 'confirmado', 'confirmada', 'confirmar', 'confirma', 'ok', 'okay', 'dale', 'claro',
      'acepto', 'listo', 'perfecto', 'correcto', 'exacto', 'reservalo', 'adelante', 'vale', 'obvio',
    ];
    if (words.includes('no')) return 'no';
    if (words.some((w) => yes.includes(w))) return 'yes';
    const cancelWords = ['cancelar', 'cancela', 'cancelo', 'cancelado', 'anula', 'anular'];
    if (words.some((w) => cancelWords.includes(w))) return 'no';
    return null;
  }

  /**
   * A yes/no to a proposal made in an earlier message is decided here, not by the model: the
   * booking is created only if the resident clearly agreed to what was proposed.
   */
  function refOf(input: unknown): string | null {
    const ref = (input as { reservation_ref?: unknown } | null)?.reservation_ref;
    return typeof ref === 'string' && /^[0-9a-f-]{36}$/i.test(ref) ? ref : null;
  }

  /** Upcoming reservations of this resident only (ownership is checked by personId). */
  async function listUpcoming() {
    return deps.prisma.withTenant(ctx, async (tx) => {
      const rows = await tx.reservation.findMany({
        where: {
          tenantId: resident.tenantId,
          personId: resident.personId,
          status: { in: ['CONFIRMED', 'PENDING_PAYMENT', 'PENDING_APPROVAL'] },
          endsAt: { gt: now() },
        },
        orderBy: { startsAt: 'asc' },
        take: 10,
        include: { amenities: { include: { amenity: { select: { id: true, name: true } } } } },
      });
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        startsAt: r.startsAt,
        endsAt: r.endsAt,
        declaredAttendees: r.declaredAttendees ?? 1,
        amenityIds: r.amenities.map((a) => a.amenityId ?? a.amenity?.id).filter((x): x is string => Boolean(x)),
        amenityName: r.amenities.map((a) => a.amenity.name).join(' + ') || 'Área',
      }));
    });
  }

  async function findOwnReservation(id: string) {
    const rows = await listUpcoming();
    const direct = rows.find((r) => r.id === id);
    if (direct) return direct;
    // Also allow confirmed reservations already started (pass resend during the booking window).
    return deps.prisma.withTenant(ctx, async (tx) => {
      const row = await tx.reservation.findFirst({
        where: { id, tenantId: resident.tenantId, personId: resident.personId },
        include: { amenities: { include: { amenity: { select: { id: true, name: true } } } } },
      });
      if (!row) return null;
      return {
        id: row.id,
        status: row.status,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        declaredAttendees: row.declaredAttendees ?? 1,
        amenityIds: row.amenities.map((a) => a.amenityId ?? a.amenity?.id).filter((x): x is string => Boolean(x)),
        amenityName: row.amenities.map((a) => a.amenity.name).join(' + ') || 'Área',
      };
    });
  }

  /** Sends the QR image of a confirmed reservation; throws if the image cannot be produced. */
  async function sendPass(reservationId: string, amenityName: string, when: string): Promise<void> {
    const ticket = await deps.access.getReservationTicket(ctx, reservationId);
    const base64 = ticket.qrDataUrl.split(',')[1];
    if (!base64) throw new Error('el ticket no trae imagen QR');
    const mediaId = await deps.sender.uploadImage(resident.phoneNumberId, Buffer.from(base64, 'base64'));
    await deps.sender.sendImage({
      phoneNumberId: resident.phoneNumberId,
      to: resident.waId,
      mediaId,
      caption: `Pase de acceso: ${amenityName}, ${when}. Presenta este código QR en el lector del área.`,
    });
  }

  async function confirmCancel(): Promise<string> {
    let pending = deps.pending.getCancel(resident.tenantId, resident.waId, Date.now());
    if (!pending && deps.state) {
      const persisted = await deps.state.getPending(resident.tenantId, resident.waId, now());
      if (persisted?.kind === 'cancel_booking') pending = persisted.payload as unknown as PendingCancel;
    }
    if (!pending) return 'No hay una cancelación pendiente.';
    deps.pending.clearCancel(resident.tenantId, resident.waId);
    await deps.state?.clearPending(resident.tenantId, resident.waId);
    try {
      await deps.reservations.cancel(ctx, pending.reservationId, 'Cancelada por el residente por WhatsApp', now());
      return `Reserva cancelada: ${pending.label}.`;
    } catch (err) {
      if (err instanceof DomainError) return `No se pudo cancelar la reserva: ${err.message}`;
      console.warn(JSON.stringify({ event: 'wa.cancel_failed', reason: err instanceof Error ? err.name : 'unknown' }));
      return 'Tuvimos un problema al cancelar la reserva. Intenta de nuevo en unos minutos.';
    }
  }

  async function confirmModify(): Promise<string> {
    let pending = deps.pending.getModify(resident.tenantId, resident.waId, Date.now());
    if (!pending && deps.state) {
      const persisted = await deps.state.getPending(resident.tenantId, resident.waId, now());
      if (persisted?.kind === 'modify_booking') pending = persisted.payload as unknown as PendingModify;
    }
    if (!pending) return 'No hay una modificación pendiente.';
    deps.pending.clearModify(resident.tenantId, resident.waId);
    await deps.state?.clearPending(resident.tenantId, resident.waId);
    try {
      await deps.reservations.update(
        ctx,
        pending.reservationId,
        {
          amenityIds: pending.amenityIds,
          startsAt: pending.startsAt,
          endsAt: pending.endsAt,
          declaredAttendees: pending.declaredAttendees,
        },
        now(),
      );
      return `¡Listo! Tu reserva fue modificada a: ${pending.label}.`;
    } catch (err) {
      if (err instanceof DomainError) return `No se pudo modificar la reserva: ${err.message}`;
      console.warn(JSON.stringify({ event: 'wa.modify_failed', reason: err instanceof Error ? err.name : 'unknown' }));
      return 'Tuvimos un problema al modificar la reserva. Intenta de nuevo en unos minutos.';
    }
  }

  async function preempt(text: string): Promise<string | null> {
    const decision = classifyAnswer(text);
    let pending = deps.pending.get(resident.tenantId, resident.waId, Date.now());
    let cancel = deps.pending.getCancel(resident.tenantId, resident.waId, Date.now());
    let modify = deps.pending.getModify(resident.tenantId, resident.waId, Date.now());

    if (!pending && !cancel && !modify && deps.state) {
      const persisted = await deps.state.getPending(resident.tenantId, resident.waId, now());
      if (persisted?.kind === 'booking') pending = persisted.payload as unknown as PendingBooking;
      else if (persisted?.kind === 'cancel_booking') cancel = persisted.payload as unknown as PendingCancel;
      else if (persisted?.kind === 'modify_booking') modify = persisted.payload as unknown as PendingModify;
    }

    if (pending && pending.proposedInTurn !== turnId) {
      if (decision === 'yes') {
        try {
          return await run('confirm_booking', {});
        } catch (err) {
          console.warn(JSON.stringify({ event: 'wa.confirm_failed', reason: err instanceof Error ? err.name : 'unknown' }));
          return 'Tuvimos un problema al confirmar tu reserva. Intenta de nuevo en unos minutos.';
        }
      }
      if (decision === 'no') {
        deps.pending.clear(resident.tenantId, resident.waId);
        await deps.state?.clearPending(resident.tenantId, resident.waId);
        return 'Listo, no hice ninguna reserva.';
      }
      return null;
    }
    if (cancel && cancel.proposedInTurn !== turnId) {
      if (decision === 'yes') return confirmCancel();
      if (decision === 'no') {
        deps.pending.clearCancel(resident.tenantId, resident.waId);
        await deps.state?.clearPending(resident.tenantId, resident.waId);
        return 'Listo, la reserva sigue activa.';
      }
    }
    if (modify && modify.proposedInTurn !== turnId) {
      if (decision === 'yes') return confirmModify();
      if (decision === 'no') {
        deps.pending.clearModify(resident.tenantId, resident.waId);
        await deps.state?.clearPending(resident.tenantId, resident.waId);
        return 'Listo, mantuve tu reserva sin cambios.';
      }
    }
    return null;
  }

  function consumeDirectOutbound(): DirectOutboundMessage | null {
    const out = directOutbound;
    directOutbound = null;
    return out;
  }

  function consumeReplyButtons(): InteractiveButtonOption[] | null {
    const btns = replyButtons;
    replyButtons = null;
    return btns;
  }

  return { definitions: RESERVATION_TOOL_DEFINITIONS, run, preempt, consumeDirectOutbound, consumeReplyButtons };
}

