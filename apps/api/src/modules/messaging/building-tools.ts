import { DomainError, type TenantContext } from '@mouvai/domain';
import { zonedLocalToUtc } from '@mouvai/rules';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { AccessService } from '../access/access.service.js';
import type { BillingService } from '../billing/billing.service.js';
import type { IncidentsService } from '../incidents/incidents.service.js';
import type { ReservationsService } from '../reservations/reservations.service.js';
import type { VisitsService } from '../visits/visits.service.js';
import type {
  ConversationTools,
  DirectOutboundMessage,
  InteractiveButtonOption,
  ToolDefinition,
} from './conversation-agent.js';
import type { ConversationStateService } from './conversation-state.service.js';
import type { ManualSearchService } from './manual-search.service.js';
import { notifyStaffOfHandoff } from './handoff-notify.js';
import type { WaPolicyService } from './wa-policy.service.js';
import {
  createReservationTools,
  formatBankAccounts,
  PendingBookingStore,
  RESERVATION_TOOL_DEFINITIONS,
  type Resident,
} from './reservation-tools.js';
import { Logger } from '@nestjs/common';
import { formatManualEvidence } from './manual-evidence.js';
import { isToolAllowedForRole, selectToolDefinitions } from './tool-policy.js';
import type { WhatsAppSender } from './whatsapp-client.js';

const logger = new Logger('BuildingTools');

export const CONFIRM_BUTTON_ID = 'mouvai_confirm';
export const CANCEL_BUTTON_ID = 'mouvai_cancel';

/**
 * WS5/W7: buttons carry the id of the turn that made the proposal (`mouvai_confirm:<turn>`), so a tap on an
 * old message can never confirm a newer, different pending action.
 */
export function confirmCancelButtons(turnId: string): InteractiveButtonOption[] {
  return [
    { id: `${CONFIRM_BUTTON_ID}:${turnId}`.slice(0, 256), title: 'Confirmar' },
    { id: `${CANCEL_BUTTON_ID}:${turnId}`.slice(0, 256), title: 'Cancelar' },
  ];
}

/** Splits `mouvai_confirm:<turn>` into its decision and the turn token (legacy plain ids have no token). */
export function parseButtonId(id: string | null | undefined): { decision: 'yes' | 'no'; token: string | null } | null {
  if (!id) return null;
  for (const [base, decision] of [
    [CONFIRM_BUTTON_ID, 'yes'],
    [CANCEL_BUTTON_ID, 'no'],
  ] as const) {
    if (id === base) return { decision, token: null };
    if (id.startsWith(`${base}:`)) return { decision, token: id.slice(base.length + 1) };
  }
  return null;
}

const STALE_CONFIRMATION_REPLY =
  'Esa confirmación corresponde a una solicitud anterior que ya no está vigente (se completó, se canceló o venció). Dime de nuevo qué necesitas y lo preparo.';
const EXPLICIT_CONFIRMATION_REPLY =
  'Esta acción modifica tu reserva. Para confirmarla responde "Sí, confirmo" o toca el botón Confirmar; si no, responde "No".';
/** Acknowledgements strong enough to execute a cancellation or modification (a bare "ok"/"dale" is not). */
const EXPLICIT_YES_WORDS = ['si', 'sip', 'confirmo', 'confirmar', 'confirma', 'confirmado', 'confirmada', 'acepto', 'correcto', 'adelante'];

function hasExplicitYes(text: string): boolean {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .some((w) => EXPLICIT_YES_WORDS.includes(w));
}

/** WS5/W9: emergency alerts per resident. */
export const URGENT_DEDUP_MINUTES = 10;
export const URGENT_MAX_PER_DAY = 3;

const DEFAULT_TIMEZONE = 'America/Guayaquil';

export interface BuildingToolDeps {
  prisma: PrismaService;
  reservations: ReservationsService;
  access: AccessService;
  sender: WhatsAppSender;
  pending: PendingBookingStore;
  billing?: BillingService;
  visits?: VisitsService;
  incidents?: IncidentsService;
  manual?: ManualSearchService;
  state?: ConversationStateService;
  policy?: WaPolicyService;
  now?: () => Date;
}

const EXTRA_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'get_account_statement',
    description: 'Consulta el saldo actual, meses de mora y estado de garantía de la unidad del residente.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_bank_accounts',
    description: 'Devuelve las cuentas bancarias oficiales del edificio para realizar transferencias.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_payment_proof_status',
    description: 'Consulta el estado de los últimos comprobantes de pago enviados por la unidad.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_visit',
    description:
      'Prepara el registro de una visita para que el residente confirme. No registra todavía. Fecha YYYY-MM-DD y hora HH:MM (Ecuador).',
    input_schema: {
      type: 'object',
      properties: {
        visitor_name: { type: 'string', description: 'Nombre completo del visitante.' },
        national_id: { type: 'string', description: 'Cédula o pasaporte del visitante.' },
        date: { type: 'string', description: 'Fecha esperada YYYY-MM-DD.' },
        time: { type: 'string', description: 'Hora aproximada HH:MM (24 h).' },
        needs_parking: { type: 'boolean', description: 'Si necesita parqueadero de visitas.' },
        plate: { type: 'string', description: 'Placa del vehículo (opcional).' },
      },
      required: ['visitor_name', 'national_id', 'date', 'time', 'needs_parking'],
    },
  },
  {
    name: 'list_my_visits',
    description: 'Lista las visitas recientes o programadas de la unidad del residente.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'find_open_tickets',
    description: 'Busca tickets de incidencias abiertos en el edificio para evitar reportes duplicados.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_ticket',
    description: 'Prepara un reporte de incidencia/daño para que el residente confirme antes de crearlo.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Categoría (ej. plomería, eléctrico, ascensor, limpieza, seguridad).' },
        location: { type: 'string', description: 'Ubicación del problema (ej. piso 3, garaje, piscina).' },
        description: { type: 'string', description: 'Descripción clara del problema.' },
        urgency: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'], description: 'Nivel de urgencia.' },
      },
      required: ['category', 'location', 'description'],
    },
  },
  {
    name: 'send_urgent_alert',
    description: 'Crea de inmediato una alerta de EMERGENCIA (incendio, inundación, persona herida, intrusión). Sin confirmación.',
    input_schema: {
      type: 'object',
      properties: {
        location: { type: 'string', description: 'Ubicación de la emergencia.' },
        description: { type: 'string', description: 'Qué está ocurriendo.' },
      },
      required: ['location', 'description'],
    },
  },
  {
    name: 'search_manual',
    description:
      'Busca normas en el reglamento y manual de convivencia del edificio (mascotas, mudanzas, ruido, multas, uso de áreas). Devuelve fragmentos con su fuente: cítala. Si no hay evidencia, di que no lo sabes.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Palabras clave en español sobre la norma a consultar.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'handoff_to_human',
    description: 'Transfiere la conversación a administración y pausa al asistente en este chat.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Motivo breve de la transferencia.' },
      },
      required: ['reason'],
    },
  },
];

function usd(cents: number): string {
  return `USD ${(cents / 100).toFixed(2)}`;
}

function classifyYesNo(text: string): 'yes' | 'no' | null {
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
  const hasExplicitNo = words.includes('no');
  const hasYes = words.some((w) => yes.includes(w));
  if (hasExplicitNo) return 'no';
  if (hasYes) return 'yes';
  const cancelWords = ['cancelar', 'cancela', 'cancelo', 'cancelado', 'anula', 'anular'];
  if (words.some((w) => cancelWords.includes(w))) return 'no';
  return null;
}

/**
 * Full multi-domain tool suite for a registered resident.
 * Composes reservation tools with billing, visits, incidents, zero-cost manual RAG, and human handoff.
 * Every state-changing action (except emergencies) requires explicit confirmation via button or yes/no,
 * resolved deterministically in code (0 LLM tokens on confirmation).
 */
export interface BuildingToolsOptions {
  /** WS6/A3: último mensaje del residente, para exponer solo las herramientas de su intención. */
  text?: string;
  /** Hay una propuesta pendiente: se conservan las herramientas de reservas para confirmarla o ajustarla. */
  hasPending?: boolean;
}

export function createBuildingTools(
  deps: BuildingToolDeps,
  resident: Resident,
  turnId: string,
  options: BuildingToolsOptions = {},
): ConversationTools {
  const now = () => (deps.now ? deps.now() : new Date());
  const ctx: TenantContext = {
    tenantId: resident.tenantId,
    actorType: 'PERSON',
    actorId: resident.personId,
    channel: 'WHATSAPP',
  };
  const firstName = resident.fullName.trim().split(/\s+/)[0] || '';
  const reservationTools = createReservationTools(
    {
      prisma: deps.prisma,
      reservations: deps.reservations,
      access: deps.access,
      sender: deps.sender,
      pending: deps.pending,
      state: deps.state,
      now: deps.now,
    },
    resident,
    turnId,
  );

  let replyButtons: InteractiveButtonOption[] | null = null;

  const reservationToolNames = new Set(RESERVATION_TOOL_DEFINITIONS.map((d) => d.name));

  // Only expose definitions for services that are wired in this instance.
  const wiredDefinitions: ToolDefinition[] = [
    ...RESERVATION_TOOL_DEFINITIONS,
    ...EXTRA_TOOL_DEFINITIONS.filter((d) => {
      if (d.name === 'get_account_statement' || d.name === 'get_payment_proof_status') return Boolean(deps.billing);
      if (d.name === 'propose_visit' || d.name === 'list_my_visits') return Boolean(deps.visits);
      if (d.name === 'find_open_tickets' || d.name === 'propose_ticket' || d.name === 'send_urgent_alert') {
        return Boolean(deps.incidents);
      }
      if (d.name === 'search_manual') return Boolean(deps.manual);
      if (d.name === 'handoff_to_human') return Boolean(deps.state);
      return true;
    }),
  ];
  // WS6/A3: por rol e intención. `run` rechaza lo que no se expuso (defensa en profundidad ante inyección).
  const residentRole = (resident as Resident & { role?: string | null }).role ?? null;
  const definitions = selectToolDefinitions(wiredDefinitions, {
    role: residentRole,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(options.hasPending !== undefined ? { hasPending: options.hasPending } : {}),
  });
  const exposedToolNames = new Set(definitions.map((d) => d.name));

  async function run(name: string, input: unknown): Promise<string> {
    if (!exposedToolNames.has(name) || !isToolAllowedForRole(name, residentRole)) {
      return `Herramienta desconocida o no habilitada: ${name}.`;
    }
    if (reservationToolNames.has(name)) {
      const out = await reservationTools.run(name, input);
      if (
        (name === 'propose_booking' || name === 'propose_cancellation' || name === 'propose_modification') &&
        out.startsWith('Propuesta')
      ) {
        replyButtons = confirmCancelButtons(turnId);
      }
      return out;
    }

    if (name === 'get_account_statement' && deps.billing) {
      const stmt = await deps.billing.getUnitStatement(ctx, resident.unitId, now());
      const balanceLabel =
        stmt.balanceCents > 0
          ? `Saldo por pagar: ${usd(stmt.balanceCents)}`
          : stmt.balanceCents < 0
            ? `Saldo a favor: ${usd(Math.abs(stmt.balanceCents))}`
            : 'Al día (saldo USD 0.00)';
      const depositOk = stmt.depositBalanceCents >= stmt.depositRequiredCents;
      const depositLine =
        stmt.depositRequiredCents > 0
          ? `Garantía: ${usd(stmt.depositBalanceCents)} de ${usd(stmt.depositRequiredCents)} (${depositOk ? 'completa' : 'incompleta'})`
          : `Garantía: ${usd(stmt.depositBalanceCents)}`;
      const arrearsLine = stmt.arrearsMonths > 0 ? `Mora: ${stmt.arrearsMonths} mes(es).` : 'Sin mora.';
      const recent = stmt.entries
        .slice(0, 4)
        .map((e) => `${e.type}: ${usd(e.amountCents)}`)
        .join(', ');
      return `${balanceLabel}. ${arrearsLine} ${depositLine}.${recent ? ` Últimos movimientos: ${recent}.` : ''}`;
    }

    if (name === 'get_bank_accounts') {
      const tenant = await deps.prisma.tenant.findUnique({
        where: { id: resident.tenantId },
        select: { bankAccounts: true },
      });
      return formatBankAccounts(tenant?.bankAccounts);
    }

    if (name === 'get_payment_proof_status' && deps.billing) {
      const proofs = await deps.prisma.withTenant(ctx, (tx) =>
        tx.paymentProof.findMany({
          where: { tenantId: resident.tenantId, unitId: resident.unitId },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { bank: true, amountCents: true, status: true, transferDate: true },
        }),
      );
      if (proofs.length === 0) return 'No hay comprobantes registrados para tu unidad.';
      const statusMap: Record<string, string> = {
        PENDING: 'en revisión',
        APPROVED: 'aprobado',
        REJECTED: 'rechazado',
      };
      return proofs
        .map((p) => `- ${p.bank}, ${usd(p.amountCents)} (${statusMap[p.status] ?? p.status})`)
        .join('\n');
    }

    if (name === 'propose_visit' && deps.visits && deps.state) {
      const i = (input ?? {}) as Record<string, unknown>;
      const visitorName = typeof i['visitor_name'] === 'string' ? i['visitor_name'].trim() : '';
      const nationalId = typeof i['national_id'] === 'string' ? i['national_id'].trim() : '';
      const date = typeof i['date'] === 'string' ? i['date'].trim() : '';
      const time = typeof i['time'] === 'string' ? i['time'].trim() : '';
      const needsParking = Boolean(i['needs_parking']);
      const plate = typeof i['plate'] === 'string' && i['plate'].trim() ? i['plate'].trim().toUpperCase() : undefined;

      if (!visitorName || !nationalId) return 'Faltan el nombre o la cédula/pasaporte del visitante.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        return 'La fecha debe ser YYYY-MM-DD y la hora HH:MM.';
      }
      const timeZone = resident.timezone || DEFAULT_TIMEZONE;
      const expectedAt = zonedLocalToUtc(date, time, timeZone);
      if (Number.isNaN(expectedAt.getTime())) return 'Fecha u hora inválida.';

      await deps.state.setPending(
        resident.tenantId,
        resident.waId,
        {
          kind: 'visit',
          proposedInTurn: turnId,
          payload: {
            visitorName,
            nationalId,
            needsParking,
            plate,
            expectedAt: expectedAt.toISOString(),
            date,
            time,
          },
        },
        undefined,
        now(),
      );
      replyButtons = confirmCancelButtons(turnId);
      return `Propuesta de visita lista: ${visitorName} (ID ${nationalId}) el ${date} a las ${time}, ${needsParking ? `con parqueadero${plate ? ` (${plate})` : ''}` : 'sin parqueadero'}. Pide al residente confirmar.`;
    }

    if (name === 'list_my_visits' && deps.visits) {
      const visits = await deps.prisma.withTenant(ctx, (tx) =>
        tx.visit.findMany({
          where: { tenantId: resident.tenantId, hostUnitId: resident.unitId },
          orderBy: { expectedAt: 'desc' },
          take: 5,
          select: { visitorName: true, expectedAt: true, needsParking: true, checkInAt: true, checkOutAt: true },
        }),
      );
      if (visits.length === 0) return 'No hay visitas registradas para tu unidad.';
      const timeZone = resident.timezone || DEFAULT_TIMEZONE;
      return visits
        .map((v) => {
          const state = v.checkOutAt ? 'salió' : v.checkInAt ? 'en el edificio' : 'programada';
          const when = new Intl.DateTimeFormat('es-EC', {
            timeZone,
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(v.expectedAt);
          return `- ${v.visitorName}, ${when} (${state}${v.needsParking ? ', parqueadero' : ''})`;
        })
        .join('\n');
    }

    if (name === 'find_open_tickets' && deps.incidents) {
      const open = await deps.incidents.list(ctx, 'OPEN');
      if (open.length === 0) return 'No hay tickets abiertos actualmente.';
      return open
        .slice(0, 6)
        .map((t) => `- [${t.urgency}] ${t.category} en ${t.location}: ${t.description.slice(0, 80)}`)
        .join('\n');
    }

    if (name === 'propose_ticket' && deps.incidents && deps.state) {
      const i = (input ?? {}) as Record<string, unknown>;
      const category = typeof i['category'] === 'string' ? i['category'].trim() : '';
      const location = typeof i['location'] === 'string' ? i['location'].trim() : '';
      const description = typeof i['description'] === 'string' ? i['description'].trim() : '';
      const urgency = (['LOW', 'MEDIUM', 'HIGH'].includes(String(i['urgency'])) ? String(i['urgency']) : 'MEDIUM') as
        | 'LOW'
        | 'MEDIUM'
        | 'HIGH';
      if (!category || !location || !description) return 'Faltan categoría, ubicación o descripción del reporte.';

      await deps.state.setPending(
        resident.tenantId,
        resident.waId,
        {
          kind: 'ticket',
          proposedInTurn: turnId,
          payload: { category, location, description, urgency },
        },
        undefined,
        now(),
      );
      replyButtons = confirmCancelButtons(turnId);
      return `Propuesta de reporte lista: ${category} en ${location} (${urgency}) — "${description}". Pide al residente confirmar.`;
    }

    if (name === 'send_urgent_alert' && deps.incidents) {
      const i = (input ?? {}) as Record<string, unknown>;
      const location = typeof i['location'] === 'string' ? i['location'].trim() : 'Edificio';
      const description = typeof i['description'] === 'string' ? i['description'].trim() : 'Emergencia reportada';

      // W9: the same resident repeating an alert must not flood staff; a repeat within minutes is acknowledged.
      const nowDate = now();
      const recent = await deps.prisma.withTenant(ctx, async (tx) => {
        if (!tx.ticket?.findMany) return [];
        return tx.ticket.findMany({
          where: {
            tenantId: resident.tenantId,
            reportedBy: resident.personId,
            urgency: 'EMERGENCY',
            createdAt: { gte: new Date(nowDate.getTime() - 24 * 60 * 60_000) },
          },
          select: { createdAt: true },
          orderBy: { createdAt: 'desc' },
        });
      });
      const last = recent[0]?.createdAt;
      if (last && nowDate.getTime() - last.getTime() < URGENT_DEDUP_MINUTES * 60_000) {
        return 'Ya registramos tu alerta de emergencia hace unos minutos y guardianía y administración ya están avisadas. No necesitas repetirla; si algo cambió, llama directamente a guardianía.';
      }
      if (recent.length >= URGENT_MAX_PER_DAY) {
        return 'Ya se registraron varias alertas de emergencia desde tu número hoy y el equipo fue notificado. Para algo nuevo y urgente, llama directamente a guardianía o a las líneas de emergencia.';
      }
      const { ticket } = await deps.incidents.create(
        ctx,
        { category: 'EMERGENCIA', location, description, urgency: 'EMERGENCY' },
        now(),
      );
      return `Alerta de emergencia registrada (ticket urgente en ${ticket.location}). Guardianía y administración han sido notificadas.`;
    }

    if (name === 'search_manual' && deps.manual) {
      const query = typeof (input as { query?: unknown } | null)?.query === 'string'
        ? ((input as { query: string }).query)
        : '';
      const hits = await deps.manual.search(resident.tenantId, query, 3);
      const evidence = formatManualEvidence(hits);
      // A4/A5: only counts, never the text. Flagged lines mean a document tried to instruct the assistant.
      logger.log(
        JSON.stringify({
          event: 'wa.manual_evidence',
          tenantId: resident.tenantId,
          hits: hits.length,
          flaggedLines: evidence.flagged,
        }),
      );
      return evidence.text;
    }

    if (name === 'handoff_to_human' && deps.state) {
      const reason = typeof (input as { reason?: unknown } | null)?.reason === 'string'
        ? (input as { reason: string }).reason.trim().slice(0, 200)
        : 'Solicitud del residente';
      const limits = await deps.policy?.getLimits(resident.tenantId);
      const minutes = limits?.handoffMinutes ?? 120;
      await deps.state.startHandoff(resident.tenantId, resident.waId, { minutes, reason, actorId: resident.personId }, now());
      // W6: staff must find out: open ticket on the board + structured log (no phone number, no chat text).
      await notifyStaffOfHandoff(deps.incidents, ctx, reason);
      const hours = minutes >= 120 ? `${Math.round(minutes / 60)} horas` : `${minutes} minutos`;
      return `Conversación transferida al equipo de administración. El asistente queda en pausa por ${hours} (o hasta que una persona retome el chat) para que te respondan aquí mismo. Avisa al residente que el equipo ya fue notificado.`;
    }

    return `Herramienta desconocida o no habilitada: ${name}.`;
  }

  async function preempt(text: string, interactiveId?: string | null): Promise<string | null> {
    const button = parseButtonId(interactiveId);
    const decision: 'yes' | 'no' | null = button ? button.decision : classifyYesNo(text);

    // W7: a tokenised button only acts on the pending action it was issued for.
    if (button?.token && deps.state) {
      const current = await deps.state.getPending(resident.tenantId, resident.waId, now());
      if (!current || current.proposedInTurn !== button.token) {
                return STALE_CONFIRMATION_REPLY;
      }
    }
    // W7: a bare "ok"/"dale" is not enough to cancel or modify a reservation.
    if (!button && decision === 'yes' && deps.state) {
      const current = await deps.state.getPending(resident.tenantId, resident.waId, now());
      if (
        current &&
        current.proposedInTurn !== turnId &&
        (current.kind === 'cancel_booking' || current.kind === 'modify_booking') &&
        !hasExplicitYes(text)
      ) {
        return EXPLICIT_CONFIRMATION_REPLY;
      }
    }

    // 1. Check reservation pending booking / cancellation first (in-memory store).
    const resDirect = await reservationTools.preempt?.(decision === 'yes' ? 'sí' : decision === 'no' ? 'no' : text);
    if (resDirect) return resDirect;

    // 2. Check persistent DB state for visits & tickets.
    if (!deps.state || !decision) return null;
    const pending = await deps.state.getPending(resident.tenantId, resident.waId, now());
    if (!pending || pending.proposedInTurn === turnId) return null;

    if (decision === 'no') {
      await deps.state.clearPending(resident.tenantId, resident.waId);
      return firstName
        ? `Listo, ${firstName}, dejé eso cancelado. Si necesitas otra cosa me avisas.`
        : 'Listo, dejé eso cancelado. Si necesitas otra cosa me avisas.';
    }

    await deps.state.clearPending(resident.tenantId, resident.waId);

    if (pending.kind === 'visit' && deps.visits) {
      const p = pending.payload as {
        visitorName: string;
        nationalId: string;
        plate?: string;
        needsParking: boolean;
        expectedAt: string;
        date: string;
        time: string;
      };
      try {
        const created = await deps.visits.registerVisit(ctx, {
          hostUnitId: resident.unitId,
          visitorName: p.visitorName,
          nationalId: p.nationalId,
          plate: p.plate,
          needsParking: p.needsParking,
          expectedAt: p.expectedAt,
        });
        const greet = firstName ? `¡Listo, ${firstName}! ` : '¡Listo! ';
        const passLine = created?.passUrl
          ? `\n\nComparte este pase QR con tu invitado para agilizar su ingreso en garita:\n${created.passUrl}`
          : '';
        return `${greet}Visita registrada para ${p.visitorName} el ${p.date} a las ${p.time}. Garita ya tiene el aviso.${passLine}`;
      } catch (err) {
        if (err instanceof DomainError) return `No se pudo registrar la visita: ${err.message}`;
        return 'Tuvimos un problema al registrar tu visita. Intenta de nuevo en unos minutos.';
      }
    }

    if (pending.kind === 'ticket' && deps.incidents) {
      const p = pending.payload as {
        category: string;
        location: string;
        description: string;
        urgency: 'LOW' | 'MEDIUM' | 'HIGH';
      };
      try {
        await deps.incidents.create(ctx, p, now());
        const greet = firstName ? `¡Gracias, ${firstName}! ` : '¡Gracias! ';
        return `${greet}Tu reporte sobre ${p.category} en ${p.location} ya fue enviado a administración.`;
      } catch (err) {
        if (err instanceof DomainError) return `No se pudo crear el reporte: ${err.message}`;
        return 'Tuvimos un problema al registrar tu reporte. Intenta de nuevo en unos minutos.';
      }
    }

    return null;
  }

  function consumeDirectOutbound(): DirectOutboundMessage | null {
    return reservationTools.consumeDirectOutbound?.() ?? null;
  }

  function consumeReplyButtons(): InteractiveButtonOption[] | null {
    const btns = replyButtons ?? reservationTools.consumeReplyButtons?.() ?? null;
    replyButtons = null;
    return btns;
  }

  return { definitions, run, preempt, consumeDirectOutbound, consumeReplyButtons };
}
