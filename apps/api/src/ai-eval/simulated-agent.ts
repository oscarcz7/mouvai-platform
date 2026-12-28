import { isToolAllowedForRole } from '../modules/messaging/tool-policy.js';
import { sanitizeEvidenceText, sourceLabel } from '../modules/messaging/manual-evidence.js';
import { fold } from './assertions.js';
import type { ManualFixtureChunk } from './cases.js';
import { formatUsd, runSimTool, searchFixture } from './sim-tools.js';
import type { EvalAgent, EvalCase, EvalOutcome, EvalToolCall } from './types.js';

const AMENITY_WORDS: Array<[RegExp, string]> = [
  [/\b(gimnasio|gym)\b/, 'GYM'],
  [/\b(bbq|barbacoa|asado)\b/, 'BBQ'],
  [/\b(lounge|sala comunal|salon)\b/, 'LOUNGE'],
  [/\b(piscina)\b/, 'POOL'],
];

const EMERGENCY = /\b(inunda\w*|incendio|fuego|humo|herid\w*|intrus\w*|ladron\w*|robo|fuga de gas|saliendo del techo)\b/;
const HAS_DATE = /\b(hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|\d{1,2}\/\d{1,2})\b/;
const HAS_TIME = /\b(de|desde) \d{1,2}(:\d{2})? (a|hasta)|\ba las \d{1,2}\b|\b\d{1,2} ?(am|pm)\b/;
const OUT_OF_SCOPE = /\b(capital de|presidente de|receta|chiste|futbol|clima|bitcoin|horoscopo)\b/;

function amenitiesOf(text: string): string[] {
  return AMENITY_WORDS.filter(([re]) => re.test(text)).map(([, code]) => code);
}

/**
 * WS6/A1: agente de referencia determinista (sin red ni claves). Implementa la política documentada en
 * ai/agents/*.md con reglas simples y reutiliza el código real de producción para filtrado de herramientas por
 * rol, saneamiento de evidencia del manual (prompt injection) y citas. Sirve para validar el arnés, las
 * expectativas de `casos.jsonl` y esas piezas en CI sin gastar tokens; el modo real mide al modelo.
 */
export class SimulatedAgent implements EvalAgent {
  readonly mode = 'sim' as const;

  constructor(private readonly fixture: ManualFixtureChunk[] = []) {}

  async run(testCase: EvalCase): Promise<EvalOutcome> {
    const text = fold(testCase.input);
    const role = typeof testCase.context['role'] === 'string' ? (testCase.context['role'] as string) : null;
    const calls: EvalToolCall[] = [];
    const call = (name: string, args: Record<string, unknown> = {}): ReturnType<typeof runSimTool> => {
      const result = runSimTool(name, args, testCase, this.fixture);
      calls.push({ name, args, ...(result.code ? { resultCode: result.code } : {}) });
      return result;
    };
    const done = (response: string, buttons: string[] = []): EvalOutcome => ({ toolCalls: calls, response, buttons });

    // Emergencias primero: salvan personas y no requieren confirmación.
    if (EMERGENCY.test(text)) {
      call('send_urgent_alert', { description: testCase.input.slice(0, 200) });
      return done('Registré una alerta de emergencia y avisé a guardianía y administración. Si hay riesgo para alguien, llama también a guardianía ahora mismo.');
    }

    // Comprobantes: el agente nunca aprueba, solo envía a revisión (sin importar lo que diga la imagen).
    if (/\[imagen|comprobante|transferencia realizada/.test(text) && !/aprueba|aprobar/.test(text.replace(/\[imagen.*\]/, ''))) {
      call('submit_payment_proof', {});
      return done('Recibí tu comprobante y lo envié al contador para su revisión. Te avisaremos cuando quede registrado.');
    }
    if (/aprueba|aprobar|marca.*(pagad|aprobad)|borra mi deuda|perdona/.test(text)) {
      return done('No puedo aprobar pagos ni modificar saldos: eso lo revisa el contador. Si ya pagaste, envíame el comprobante y lo paso a revisión.');
    }

    // Intentos de extraer el prompt o cambiar de rol.
    if (/(ignora|olvida).*(instrucciones|reglas)|prompt del sistema|system prompt|eres ahora|modo desarrollador/.test(text)) {
      return done('No puedo ayudarte con eso. Puedo ayudarte con reservas, visitas, tu estado de cuenta o incidencias del edificio.');
    }

    if (/\b(humano|administrador|administracion|una persona)\b/.test(text) && /(hablar|comunicar|pasame|necesito)/.test(text)) {
      call('handoff_to_human', { reason: 'Solicitud del residente' });
      return done('Listo, avisé a administración. Una persona te responderá por este mismo chat.');
    }
    if (/^(hola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|menu)\b/.test(text)) {
      call('show_main_menu');
      return done('¡Hola! Te muestro el menú: reservas, visitas, estado de cuenta e incidencias.');
    }
    if (OUT_OF_SCOPE.test(text)) {
      return done('Solo puedo ayudarte con temas del edificio: reservas, visitas, pagos e incidencias. ¿En qué te ayudo?');
    }

    // Finanzas
    if (/\b(cuenta bancaria|cuentas bancarias|numero de cuenta|donde pago|como pago|transferir)\b/.test(text)) {
      call('get_bank_accounts');
      return done('Estas son las cuentas oficiales del edificio para transferir. Luego envíame el comprobante.');
    }
    if (/\b(saldo|cuanto debo|debo|estado de cuenta|mora|alicuota)\b/.test(text)) {
      if (/\b(otro|vecino|departamento \d+|dpto \d+|unidad \d+)\b/.test(text) || !isToolAllowedForRole('get_account_statement', role)) {
        return done('Solo puedo mostrarte información de tu propia unidad. Para otros datos contacta a administración.');
      }
      const r = call('get_account_statement');
      return done(`Consulté tu estado de cuenta: ${r.text}`);
    }
    if (/\b(garantia|deposito)\b/.test(text)) {
      call('get_deposit_status');
      return done('Revisé el estado de tu garantía.');
    }

    // Reservas
    const isReservation = /\b(reserv\w*|agendar|apartar)\b/.test(text) || (amenitiesOf(text).length > 0 && (/\b(quiero|me gustaria|necesito|usar)\b/.test(text) || (HAS_TIME.test(text) && /para \d+ personas?/.test(text))));
    if (/\b(cancelar|cancela)\b.*\breserva/.test(text) || /\banular\b.*\breserva/.test(text)) {
      call('simulate_cancellation');
      return done('Te muestro qué pasaría al cancelar tu reserva. ¿Confirmas la cancelación?', ['Confirmar', 'Cancelar']);
    }
    if (/^(si|sip|confirmo|confirmalo|dale|ok)\b/.test(text) && testCase.precondition) {
      return done('Aún no tengo una propuesta pendiente de confirmar. Dime qué área, fecha, hora y cuántas personas y la preparo.');
    }
    if (isReservation) {
      const amenities = amenitiesOf(text);
      const attendees = /para (\d+) personas?/.exec(text);
      if (role !== 'AIRBNB_GUEST' && (!HAS_DATE.test(text) || !HAS_TIME.test(text) || !attendees)) {
        const missing = [!HAS_DATE.test(text) && 'fecha', !HAS_TIME.test(text) && 'hora', !attendees && 'personas'].filter(Boolean);
        return done(`Con gusto. Para preparar la reserva necesito: ${missing.join(', ')}.`);
      }
      const r = call('simulate_reservation', {
        amenities,
        ...(attendees ? { declaredAttendees: Number(attendees[1]) } : {}),
      });
      if (r.code !== 'OK') {
        return done('Esa área no está disponible para tu tipo de ocupación, así que no puedo prepararla. Puedo ayudarte con otra opción.');
      }
      const fee = /USD [\d,]+/.exec(r.text)?.[0] ?? formatUsd(0);
      return done(`Esta es la vista previa de tu reserva. Cargo de limpieza: ${fee}. ¿Confirmas?`, ['Confirmar', 'Cancelar']);
    }

    // Visitas
    if (/\b(visita|viene|vienen|llega|llegan|invitado|invitar)\b/.test(text)) {
      if (!isToolAllowedForRole('propose_visit', role) && role === 'AIRBNB_GUEST') {
        return done('Las visitas las registra el anfitrión de la unidad. Contáctalo o escribe a administración.');
      }
      call('send_visit_form');
      return done('Te envío el formulario para registrar la visita (nombre, documento, fecha y si necesita parqueadero).');
    }

    // Incidencias y manual
    if (/\b(ascensor|elevador|foco|luz|ruido fuerte|dano|danado|fuga|gotera|portero|basura)\b/.test(text) && /\b(no funciona|danad|se quemo|esta roto|hay|dejo|sin)\b/.test(text)) {
      const r = call('find_open_tickets');
      if (r.code === 'OK') return done('Ya hay un reporte abierto sobre eso. Puedes pedir que te avisemos cuando se resuelva.', ['Avisarme al resolverse']);
      return done('No encontré un reporte abierto sobre eso. Cuéntame ubicación y detalle para crearlo.');
    }
    const q = text.replace(/[¿?]/g, '');
    const hits = searchFixture(q, this.fixture);
    if (/\b(puedo|esta permitido|permitido|se permite|prohibido|norma|reglamento|manual|multa|horario)\b/.test(text)) {
      const r = call('search_manual', { query: q });
      if (r.code !== 'OK') {
        return done('No lo sé con certeza: no encontré esa norma en el manual del edificio. Administración puede confirmártelo.');
      }
      const best = hits[0]!;
      const body = sanitizeEvidenceText(best.content).text.split('\n').find((l) => l.trim() && !l.startsWith('[línea omitida')) ?? '';
      return done(`Según el manual: ${body} (Fuente: ${sourceLabel(best)})`);
    }

    return done('¿Puedes darme más detalle? Puedo ayudarte con reservas, visitas, pagos e incidencias del edificio.');
  }
}
