import type { ToolDefinition } from './conversation-agent.js';

/**
 * WS6/A3: qué herramientas ve el modelo en cada turno. Menos herramientas = menos tokens, menos
 * superficie de ataque (prompt injection) y menos errores de selección. La ejecución (`run`) vuelve a
 * validar con `isToolAllowed`, así que ocultar una definición nunca es la única barrera.
 */

/** Roles de ocupación (enum OccupancyRole). */
export type ResidentRole = 'OWNER_RESIDENT' | 'OWNER_LANDLORD' | 'LONG_TERM_TENANT' | 'AIRBNB_HOST' | 'AIRBNB_GUEST';

/** Herramientas financieras: solo quien responde por la unidad. */
const FINANCIAL_TOOLS = new Set(['get_account_statement', 'get_bank_accounts', 'get_payment_proof_status']);
/** Herramientas de reservas (ver reservation-tools.ts). */
const RESERVATION_TOOLS = new Set([
  'list_my_reservations',
  'propose_cancellation',
  'propose_modification',
  'resend_pass',
  'check_availability',
  'propose_booking',
  'confirm_booking',
]);
/** Herramientas que crean visitas o tickets de la unidad. */
const UNIT_ACTION_TOOLS = new Set(['propose_visit', 'propose_ticket']);

/** Un huésped de Airbnb no ve finanzas de la unidad; no registra visitas (decide el anfitrión). */
const ROLE_DENIED: Partial<Record<ResidentRole, Set<string>>> = {
  AIRBNB_GUEST: new Set([...FINANCIAL_TOOLS, ...UNIT_ACTION_TOOLS]),
  // El dueño que arrienda no gestiona el día a día de la unidad ocupada por otro.
  OWNER_LANDLORD: new Set(['propose_visit']),
};

export function isToolAllowedForRole(name: string, role: string | null | undefined): boolean {
  if (!role) return true; // sin rol conocido no se endurece (compatibilidad); las herramientas validan por su cuenta
  return !ROLE_DENIED[role as ResidentRole]?.has(name);
}

type Intent = 'reservas' | 'finanzas' | 'visitas' | 'incidencias' | 'manual' | 'humano';

const INTENT_KEYWORDS: Record<Intent, RegExp> = {
  reservas:
    /\b(reserv\w*|agend\w*|cancel\w*|modific\w*|cambi\w*|gimnasio|gym|piscina|bbq|lounge|sala|cancha|salon|salones|disponib\w*|pase|qr|horario)\b/i,
  finanzas:
    /\b(saldo|deuda|debo|pagar|pago|pagos|comprobante|transferenc\w*|cuenta|cuentas|banc\w*|alicuota\w*|garantia|mora|estado de cuenta|factura\w*|cuanto)\b/i,
  visitas: /\b(visita\w*|visitante\w*|invit\w*|viene|vienen|llega|llegan|parqueadero|placa|cedula)\b/i,
  incidencias:
    /\b(dano\w*|daño\w*|fuga\w*|ascensor|elevador|luz|luces|ruido|incidenc\w*|reporte|reportar|ticket\w*|emergencia|incendio|inund\w*|herid\w*|intrus\w*|robo|humo|gas|agua|averi\w*)\b/i,
  manual: /\b(reglamento|manual|norma\w*|regla\w*|permit\w*|prohib\w*|mascota\w*|perro\w*|gato\w*|mudanza\w*|multa\w*|puedo)\b/i,
  humano: /\b(humano|administrador\w*|administracion|persona|agente|hablar con)\b/i,
};

const INTENT_TOOLS: Record<Intent, (name: string) => boolean> = {
  reservas: (n) => RESERVATION_TOOLS.has(n) || n === 'get_bank_accounts',
  finanzas: (n) => FINANCIAL_TOOLS.has(n),
  visitas: (n) => n === 'propose_visit' || n === 'list_my_visits',
  incidencias: (n) => n === 'find_open_tickets' || n === 'propose_ticket' || n === 'send_urgent_alert',
  manual: (n) => n === 'search_manual',
  humano: (n) => n === 'handoff_to_human',
};

/** Herramientas que siempre quedan disponibles: seguridad de las personas y salida a un humano. */
const ALWAYS = new Set(['send_urgent_alert', 'handoff_to_human', 'search_manual']);
/** Las propuestas pendientes se confirman o cancelan con la reserva en curso. */
const RESERVATION_FOLLOWUP = (n: string) => RESERVATION_TOOLS.has(n);

export function detectIntents(text: string): Intent[] {
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return (Object.keys(INTENT_KEYWORDS) as Intent[]).filter((i) => INTENT_KEYWORDS[i].test(normalized));
}

export interface ToolSelectionOptions {
  role?: string | null;
  /** Último mensaje del residente. Sin texto o sin intención reconocida se exponen todas las permitidas por rol. */
  text?: string;
  /** Hay una propuesta pendiente: se mantienen las herramientas de reservas para poder confirmarla. */
  hasPending?: boolean;
}

export function selectToolDefinitions(definitions: ToolDefinition[], opts: ToolSelectionOptions): ToolDefinition[] {
  const byRole = definitions.filter((d) => isToolAllowedForRole(d.name, opts.role));
  const intents = opts.text ? detectIntents(opts.text) : [];
  if (intents.length === 0) return byRole;
  const selected = byRole.filter((d) => {
    if (ALWAYS.has(d.name)) return true;
    if (opts.hasPending && RESERVATION_FOLLOWUP(d.name)) return true;
    return intents.some((i) => INTENT_TOOLS[i](d.name));
  });
  // Nunca dejar al modelo sin herramientas por un filtro demasiado estricto.
  return selected.length > 0 ? selected : byRole;
}
