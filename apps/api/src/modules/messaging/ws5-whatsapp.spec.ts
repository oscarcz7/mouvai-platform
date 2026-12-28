import { describe, expect, it } from 'vitest';
import { DomainError } from '@mouvai/domain';
import { confirmCancelButtons, createBuildingTools, CONFIRM_BUTTON_ID, URGENT_DEDUP_MINUTES, URGENT_MAX_PER_DAY } from './building-tools.js';
import { ConversationStateService } from './conversation-state.service.js';
import { InboundReplyService } from './inbound-reply.service.js';
import { MessagingController } from './messaging.controller.js';
import { handlePaymentProof, type PaymentProofDeps } from './payment-proof-flow.js';
import { PendingBookingStore, type Resident } from './reservation-tools.js';
import { WaPolicyService, WhatsAppWindowClosedError } from './wa-policy.service.js';
import { extractMessageStatuses } from './whatsapp-payload.js';
import {
  checkMediaAcceptable,
  WhatsAppApiError,
  WhatsAppClient,
  WhatsAppMediaRejectedError,
  type WhatsAppSender,
} from './whatsapp-client.js';

const resident: Resident = {
  tenantId: 't1',
  waId: '593978770599',
  phoneNumberId: 'pn-1',
  personId: 'p1',
  unitId: 'u1',
  fullName: 'Carlos Pérez',
};

/** Fake of the Meta client: records every call; behaviour is scripted per test. */
function fakeSender(over: Partial<WhatsAppSender> = {}) {
  const calls: Array<{ kind: string; arg: unknown }> = [];
  const sender: WhatsAppSender = {
    sendText: async (m) => {
      calls.push({ kind: 'text', arg: m });
      return `wamid.T${calls.length}`;
    },
    sendTemplate: async (m) => {
      calls.push({ kind: 'template', arg: m });
      return `wamid.P${calls.length}`;
    },
    uploadImage: async () => 'media',
    sendImage: async () => 'wamid.I',
    downloadMedia: async () => ({ data: Buffer.from('x'), mimeType: 'image/png' }),
    ...over,
  };
  return { sender, calls };
}

/** Policy whose database-backed questions are scripted. */
function fakePolicy(over: Record<string, unknown> = {}) {
  const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
  const policy = {
    getLimits: async () => ({ handoffMinutes: 45, ratePerMinute: 8, dailyTokenCap: 1000 }),
    isRateLimited: async () => false,
    noticeRecentlySent: async () => false,
    tokensUsedToday: async () => 0,
    recordUsage: async (_t: string, _w: string, _d: string, u: { inputTokens: number; outputTokens: number }) => {
      usage.push(u);
    },
    ...over,
  };
  return { policy: policy as unknown as WaPolicyService, usage };
}

// ---------------------------------------------------------------------------------------------
// W1 + W2 + W4: inbound reply worker
// ---------------------------------------------------------------------------------------------
type InboundRow = { from_wa_id: string; message_type: string; body_text: string | null; processed_at: Date | null };

function replyPrisma(opts: { row?: InboundRow; claim?: boolean } = {}) {
  const row = opts.row ?? { from_wa_id: '593978770599', message_type: 'text', body_text: 'Hola', processed_at: null };
  const executed: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('processing_at = now()')) return opts.claim === false ? [] : [{ wa_message_id: 'wamid.IN1' }];
      if (sql.includes('received_at')) return [];
      return [row];
    },
    $executeRaw: async (strings: TemplateStringsArray) => {
      executed.push(strings.join('?'));
      return 1;
    },
    auditLog: { create: async (a: { data: Record<string, unknown> }) => audits.push(a.data) },
    person: {
      findFirst: async () => ({ id: 'p1', fullName: 'Residente', occupancies: [{ unitId: 'u1', role: 'OWNER_RESIDENT' }] }),
    },
  };
  const prisma = {
    tenant: { findUnique: async () => ({ whatsappPhoneNumberId: 'pn-1', timezone: 'America/Guayaquil' }) },
    withTenant: async (_c: unknown, fn: (t: never) => Promise<unknown>) => fn(tx as never),
  };
  return { prisma, executed, audits };
}

function replyService(
  prisma: unknown,
  sender: WhatsAppSender,
  agent: { reply: (t: never) => Promise<string> },
  policy?: WaPolicyService,
  state?: ConversationStateService,
) {
  return new InboundReplyService(
    prisma as never,
    {} as never,
    agent as never,
    sender,
    {} as never,
    {} as never,
    new PendingBookingStore(),
    {} as never,
    { extract: async () => null },
    undefined,
    undefined,
    undefined,
    state,
    undefined,
    policy,
  );
}

describe('W1 reintentos y escalamiento', () => {
  const failingAgent = { reply: async () => Promise.reject(new Error('LLM caído')) };

  it('un fallo antes del último intento se relanza sin disculpa ni escalamiento', async () => {
    const { prisma } = replyPrisma();
    const { sender, calls } = fakeSender();
    const svc = replyService(prisma, sender, failingAgent, fakePolicy().policy);
    await expect(
      svc.handleWithRetryPolicy({ tenantId: 't1', waMessageId: 'wamid.IN1' }, { retryCount: 1, retryLimit: 3 }),
    ).rejects.toThrow('LLM caído');
    expect(calls).toHaveLength(0);
  });

  it('en el último intento envía disculpa, pausa el bot, audita y relanza para ir a la cola muerta', async () => {
    const { prisma, audits, executed } = replyPrisma();
    const { sender, calls } = fakeSender();
    const state = new ConversationStateService({ withTenant: async () => undefined } as never);
    const svc = replyService(prisma, sender, failingAgent, fakePolicy().policy, state);
    await expect(
      svc.handleWithRetryPolicy({ tenantId: 't1', waMessageId: 'wamid.IN1' }, { retryCount: 3, retryLimit: 3 }),
    ).rejects.toThrow('LLM caído');
    const sent = calls.filter((c) => c.kind === 'text');
    expect(sent).toHaveLength(1);
    expect((sent[0]!.arg as { body: string }).body).toMatch(/Ya avisamos a administración/);
    expect(await state.isHandedOff('t1', '593978770599')).toBe(true);
    expect(audits.some((a) => a['action'] === 'WA_REPLY_EXHAUSTED')).toBe(true);
    expect(executed.some((e) => e.includes('processed_at = now()'))).toBe(true);
  });

  it('si Meta también falla al pedir disculpas, el escalamiento no lanza otra excepción distinta', async () => {
    const { prisma } = replyPrisma();
    const { sender } = fakeSender({ sendText: async () => Promise.reject(new WhatsAppApiError(500, undefined, 'meta down')) });
    const svc = replyService(prisma, sender, failingAgent, fakePolicy().policy);
    await expect(
      svc.handleWithRetryPolicy({ tenantId: 't1', waMessageId: 'wamid.IN1' }, { retryCount: 3, retryLimit: 3 }),
    ).rejects.toThrow('LLM caído');
  });
});

describe('W2 estado processing', () => {
  it('si otro worker ya reclamó el mensaje no se envía nada (sin respuesta duplicada)', async () => {
    const { prisma } = replyPrisma({ claim: false });
    const { sender, calls } = fakeSender();
    let agentCalls = 0;
    const svc = replyService(prisma, sender, { reply: async () => { agentCalls += 1; return 'hola'; } });
    await svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });
    expect(calls).toHaveLength(0);
    expect(agentCalls).toBe(0);
  });

  it('si el envío falla, el claim se libera para que el reintento pueda responder', async () => {
    const released: string[] = [];
    const { prisma } = replyPrisma();
    const origWith = prisma.withTenant;
    prisma.withTenant = async (c: unknown, fn: (t: never) => Promise<unknown>) =>
      origWith(c, async (tx: never) => {
        const wrapped = {
          ...(tx as object),
          $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
            if (s.join('?').includes('processing_at = NULL')) released.push('x');
            return (tx as { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }).$queryRaw(s, ...v);
          },
        };
        return fn(wrapped as never);
      });
    const { sender } = fakeSender({ sendText: async () => Promise.reject(new WhatsAppApiError(500, undefined, 'meta down')) });
    const svc = replyService(prisma, sender, { reply: async () => 'hola' });
    await expect(svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' })).rejects.toThrow('meta down');
    expect(released).toHaveLength(1);
  });

  it('un fallo al registrar la respuesta ya enviada no se relanza (evita duplicar el mensaje)', async () => {
    const { prisma } = replyPrisma();
    const origWith = prisma.withTenant;
    prisma.withTenant = async (c: unknown, fn: (t: never) => Promise<unknown>) =>
      origWith(c, async (tx: never) => {
        const wrapped = {
          ...(tx as object),
          $executeRaw: async (s: TemplateStringsArray) => {
            if (s.join('?').includes('INSERT INTO wa_messages')) throw new Error('db down');
            return 1;
          },
        };
        return fn(wrapped as never);
      });
    const { sender, calls } = fakeSender();
    const svc = replyService(prisma, sender, { reply: async () => 'hola' });
    await expect(svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' })).resolves.toBeUndefined();
    expect(calls.filter((c) => c.kind === 'text')).toHaveLength(1);
  });
});

describe('W4 límites por remitente y costo diario', () => {
  it('sobre el límite por minuto: respuesta fija, sin llamar al modelo', async () => {
    const { prisma } = replyPrisma();
    const { sender, calls } = fakeSender();
    let agentCalls = 0;
    const { policy } = fakePolicy({ isRateLimited: async () => true });
    const svc = replyService(prisma, sender, { reply: async () => { agentCalls += 1; return 'x'; } }, policy);
    await svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });
    expect(agentCalls).toBe(0);
    expect((calls[0]!.arg as { body: string }).body).toMatch(/muchos mensajes seguidos/);
  });

  it('el aviso fijo se envía una sola vez por minuto; los siguientes mensajes se descartan en silencio', async () => {
    const { prisma } = replyPrisma();
    const { sender, calls } = fakeSender();
    const { policy } = fakePolicy({ isRateLimited: async () => true, noticeRecentlySent: async () => true });
    const svc = replyService(prisma, sender, { reply: async () => 'x' }, policy);
    await svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });
    expect(calls).toHaveLength(0);
  });

  it('bajo el límite el agente responde y su consumo de tokens se registra', async () => {
    const { prisma } = replyPrisma();
    const { sender, calls } = fakeSender();
    const { policy, usage } = fakePolicy();
    const agent = {
      reply: async (turn: { onUsage?: (u: { inputTokens: number; outputTokens: number }) => void }) => {
        turn.onUsage?.({ inputTokens: 300, outputTokens: 40 });
        turn.onUsage?.({ inputTokens: 100, outputTokens: 10 });
        return 'Hola Carlos';
      },
    };
    const svc = replyService(prisma, sender, agent as never, policy);
    await svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });
    expect((calls[0]!.arg as { body: string }).body).toBe('Hola Carlos');
    expect(usage).toEqual([{ inputTokens: 400, outputTokens: 50 }]);
  });

  it('con el tope diario agotado responde un mensaje fijo y no llama al modelo', async () => {
    const { prisma } = replyPrisma();
    const { sender, calls } = fakeSender();
    let agentCalls = 0;
    const { policy } = fakePolicy({ tokensUsedToday: async () => 1000 });
    const svc = replyService(prisma, sender, { reply: async () => { agentCalls += 1; return 'x'; } }, policy);
    await svc.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });
    expect(agentCalls).toBe(0);
    expect((calls[0]!.arg as { body: string }).body).toMatch(/límite diario/);
  });
});

// ---------------------------------------------------------------------------------------------
// W3: ventana de 24 h y plantillas
// ---------------------------------------------------------------------------------------------
describe('W3 ventana de 24 h y plantillas', () => {
  const params = { tenantId: 't1', phoneNumberId: 'pn-1', to: '593978770599', body: 'Aprobamos tu pago', template: 'payment_update' as const };
  const env = { WA_TEMPLATE_PAYMENT_UPDATE: 'aviso_pago', WA_TEMPLATE_LANGUAGE: 'es_EC' } as NodeJS.ProcessEnv;
  const policyWith = (open: boolean) => {
    const p = new WaPolicyService({} as never);
    p.isWithinServiceWindow = async () => open;
    return p;
  };

  it('dentro de la ventana usa texto libre', async () => {
    const { sender, calls } = fakeSender();
    const res = await policyWith(true).sendWithWindow(sender, params, new Date(), env);
    expect(res.mode).toBe('text');
    expect(calls.map((c) => c.kind)).toEqual(['text']);
  });

  it('fuera de la ventana usa la plantilla aprobada con el texto como parámetro', async () => {
    const { sender, calls } = fakeSender();
    const res = await policyWith(false).sendWithWindow(sender, params, new Date(), env);
    expect(res.mode).toBe('template');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      kind: 'template',
      arg: { name: 'aviso_pago', languageCode: 'es_EC', bodyParams: ['Aprobamos tu pago'] },
    });
  });

  it('fuera de la ventana y sin plantilla configurada falla de forma explícita (no envía texto)', async () => {
    const { sender, calls } = fakeSender();
    await expect(policyWith(false).sendWithWindow(sender, params, new Date(), {} as NodeJS.ProcessEnv)).rejects.toBeInstanceOf(
      WhatsAppWindowClosedError,
    );
    expect(calls).toHaveLength(0);
  });

  it('si Meta rechaza el texto con 131047 reintenta con la plantilla', async () => {
    const { sender, calls } = fakeSender({
      sendText: async () => Promise.reject(new WhatsAppApiError(400, 131047, 'Re-engagement')),
    });
    const res = await policyWith(true).sendWithWindow(sender, params, new Date(), env);
    expect(res.mode).toBe('template');
    expect(calls.map((c) => c.kind)).toEqual(['template']);
  });

  it('otros errores de Meta no se disfrazan de plantilla', async () => {
    const { sender } = fakeSender({ sendText: async () => Promise.reject(new WhatsAppApiError(500, 1, 'boom')) });
    await expect(policyWith(true).sendWithWindow(sender, params, new Date(), env)).rejects.toThrow('boom');
  });

  it('WhatsAppClient.sendTemplate arma el payload de plantilla de Meta', async () => {
    const sent: Array<{ body?: string | FormData }> = [];
    const client = new WhatsAppClient('tok', async (_u, init) => {
      sent.push(init);
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.TPL' }] }) };
    });
    const id = await client.sendTemplate({ phoneNumberId: 'pn', to: '593', name: 'aviso_pago', languageCode: 'es', bodyParams: ['a'] });
    expect(id).toBe('wamid.TPL');
    expect(JSON.parse(sent[0]!.body as string)).toMatchObject({
      type: 'template',
      template: { name: 'aviso_pago', language: { code: 'es' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'a' }] }] },
    });
  });

  it('la respuesta del personal fuera de ventana sin plantilla da un error de dominio claro', async () => {
    process.env['WA_ACCESS_TOKEN'] = 'x';
    try {
      const state = new ConversationStateService({
        tenant: { findUnique: async () => ({ whatsappPhoneNumberId: 'pn-1' }) },
        withTenant: async (_c: unknown, fn: (t: unknown) => Promise<unknown>) => fn({}),
      } as never);
      const { sender } = fakeSender();
      const ctx = { tenantId: 't1', actorType: 'USER', actorId: 'u', channel: 'WEB' } as never;
      await expect(state.sendStaffReply(ctx, '593978770599', 'Hola', sender, policyWith(false))).rejects.toMatchObject({
        code: 'WA_WINDOW_CLOSED',
      });
      await expect(state.sendStaffReply(ctx, '593978770599', 'Hola', sender, policyWith(false))).rejects.toBeInstanceOf(DomainError);
    } finally {
      delete process.env['WA_ACCESS_TOKEN'];
    }
  });
});

// ---------------------------------------------------------------------------------------------
// W5: media
// ---------------------------------------------------------------------------------------------
describe('W5 límite de tamaño y tipo de media', () => {
  it('acepta imágenes permitidas dentro del límite', () => {
    expect(() => checkMediaAcceptable('image/jpeg', 1000, 5000)).not.toThrow();
    expect(() => checkMediaAcceptable('image/png; charset=binary', 5000, 5000)).not.toThrow();
  });

  it('rechaza tipos no permitidos y tamaños excesivos', () => {
    expect(() => checkMediaAcceptable('application/pdf', 10, 5000)).toThrow(WhatsAppMediaRejectedError);
    expect(() => checkMediaAcceptable('image/png', 5001, 5000)).toThrow(WhatsAppMediaRejectedError);
    expect(() => checkMediaAcceptable(undefined, 10, 5000)).toThrow(WhatsAppMediaRejectedError);
  });

  function mediaFetch(meta: { mime_type: string; file_size?: number }, fileBytes = 10) {
    const urls: string[] = [];
    const fn = async (url: string) => {
      urls.push(url);
      if (url.includes('/media-1')) return { ok: true, status: 200, json: async () => ({ url: 'https://cdn/file', ...meta }) };
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(fileBytes) };
    };
    return { fn: fn as never, urls };
  }

  it('el cliente rechaza por metadatos de Meta ANTES de descargar el archivo', async () => {
    const { fn, urls } = mediaFetch({ mime_type: 'image/png', file_size: 50 * 1024 * 1024 });
    await expect(new WhatsAppClient('tok', fn).downloadMedia('media-1')).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE' });
    expect(urls).toEqual([expect.stringContaining('/media-1')]);
  });

  it('el cliente rechaza un tipo no permitido sin descargar', async () => {
    const { fn, urls } = mediaFetch({ mime_type: 'application/pdf', file_size: 10 });
    await expect(new WhatsAppClient('tok', fn).downloadMedia('media-1')).rejects.toMatchObject({ code: 'MEDIA_TYPE_NOT_ALLOWED' });
    expect(urls).toHaveLength(1);
  });

  it('aplica el tope también al tamaño real cuando Meta no informa file_size', async () => {
    const { fn } = mediaFetch({ mime_type: 'image/png' }, 6 * 1024 * 1024);
    await expect(new WhatsAppClient('tok', fn).downloadMedia('media-1')).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE' });
  });

  it('descarga una imagen válida', async () => {
    const { fn } = mediaFetch({ mime_type: 'image/jpeg', file_size: 10 });
    const file = await new WhatsAppClient('tok', fn).downloadMedia('media-1');
    expect(file.mimeType).toBe('image/jpeg');
    expect(file.data.byteLength).toBe(10);
  });

  function proofDeps(download: () => Promise<{ data: Buffer; mimeType: string }>) {
    let downloads = 0;
    const deps = {
      prisma: {
        withTenant: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            reservation: {
              findMany: async () => [{ id: 'r1', totalCents: 1000, amenities: [{ amenity: { name: 'Home Cine' } }] }],
            },
            paymentProof: { findFirst: async () => null, findMany: async () => [] },
          }),
      },
      billing: {},
      extractor: { extract: async () => null },
      sender: { downloadMedia: async () => { downloads += 1; return download(); } },
    } as unknown as PaymentProofDeps;
    return { deps, downloads: () => downloads };
  }

  it('el flujo de comprobantes responde claro a un PDF sin descargarlo', async () => {
    const { deps, downloads } = proofDeps(async () => ({ data: Buffer.from('x'), mimeType: 'image/png' }));
    const out = await handlePaymentProof(deps, resident, { waMessageId: 'w1', mediaId: 'm', mediaMime: 'application/pdf' });
    expect(out).toMatch(/JPG, PNG o WEBP/);
    expect(downloads()).toBe(0);
  });

  it('el flujo de comprobantes explica que la imagen es demasiado pesada', async () => {
    const { deps } = proofDeps(async () => {
      throw new WhatsAppMediaRejectedError('MEDIA_TOO_LARGE', 'grande');
    });
    const out = await handlePaymentProof(deps, resident, { waMessageId: 'w1', mediaId: 'm', mediaMime: 'image/png' });
    expect(out).toMatch(/demasiado pesada/);
  });
});

// ---------------------------------------------------------------------------------------------
// W6 / W7 / W9: herramientas del agente
// ---------------------------------------------------------------------------------------------
function toolDeps(opts: { tickets?: Array<{ createdAt: Date }>; limits?: { handoffMinutes: number } } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const state = new ConversationStateService({ withTenant: async () => undefined } as never);
  const handoffs: Array<{ minutes: number; reason: string }> = [];
  const origStart = state.startHandoff.bind(state);
  state.startHandoff = async (t, w, o, n) => {
    handoffs.push({ minutes: o.minutes, reason: o.reason });
    return origStart(t, w, o, n);
  };
  const now = new Date('2026-12-10T15:00:00.000Z');
  return {
    created,
    handoffs,
    state,
    now,
    deps: {
      prisma: {
        withTenant: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) =>
          fn({ ticket: { findMany: async () => opts.tickets ?? [] } }),
      } as never,
      reservations: {} as never,
      access: {} as never,
      sender: {} as never,
      pending: new PendingBookingStore(),
      incidents: {
        list: async () => [],
        create: async (_c: unknown, input: Record<string, unknown>) => {
          created.push(input);
          return { ticket: { id: 'tk', location: input['location'] }, possibleDuplicates: [] };
        },
      } as never,
      state,
      policy: fakePolicy({ getLimits: async () => ({ handoffMinutes: opts.limits?.handoffMinutes ?? 30, ratePerMinute: 8, dailyTokenCap: 1000 }) }).policy,
      now: () => now,
    },
  };
}

describe('W6 handoff humano', () => {
  it('usa la duración configurada, avisa al personal con un ticket y deja auditoría en el estado', async () => {
    const f = toolDeps({ limits: { handoffMinutes: 30 } });
    const tools = createBuildingTools(f.deps, resident, 'm1');
    const out = await tools.run('handoff_to_human', { reason: 'Quiero hablar con administración' });
    expect(f.handoffs).toEqual([{ minutes: 30, reason: 'Quiero hablar con administración' }]);
    expect(out).toMatch(/30 minutos/);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({ category: 'ATENCION_HUMANA', urgency: 'MEDIUM' });
    expect(JSON.stringify(f.created[0])).not.toContain('593978770599');
    expect(await f.state.isHandedOff('t1', resident.waId, f.now)).toBe(true);
  });

  it('el bot retoma solo cuando vence la pausa', async () => {
    const f = toolDeps({ limits: { handoffMinutes: 30 } });
    await createBuildingTools(f.deps, resident, 'm1').run('handoff_to_human', { reason: 'x' });
    const later = new Date(f.now.getTime() + 31 * 60_000);
    expect(await f.state.isHandedOff('t1', resident.waId, later)).toBe(false);
  });

  it('si el ticket para el personal falla, la pausa igual queda activa', async () => {
    const f = toolDeps();
    (f.deps.incidents as { create: unknown }).create = async () => {
      throw new Error('db');
    };
    await createBuildingTools(f.deps, resident, 'm1').run('handoff_to_human', { reason: 'x' });
    expect(await f.state.isHandedOff('t1', resident.waId, f.now)).toBe(true);
  });
});

describe('W7 confirmación ligada a la acción pendiente', () => {
  const visitInput = {
    visitor_name: 'Ana López',
    national_id: '1712345678',
    date: '2026-12-12',
    time: '15:00',
    needs_parking: false,
  };

  function withVisits() {
    const f = toolDeps();
    const registered: unknown[] = [];
    (f.deps as Record<string, unknown>)['visits'] = {
      registerVisit: async (_c: unknown, input: unknown) => {
        registered.push(input);
        return { id: 'v1', passUrl: 'http://x/pass' };
      },
    };
    return { ...f, registered };
  }

  it('el botón del turno correcto confirma la propuesta', async () => {
    const f = withVisits();
    await createBuildingTools(f.deps, resident, 'm1').run('propose_visit', visitInput);
    const out = await createBuildingTools(f.deps, resident, 'm2').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    expect(out).toContain('Visita registrada');
    expect(f.registered).toHaveLength(1);
  });

  it('un botón de una propuesta anterior NO confirma la propuesta nueva', async () => {
    const f = withVisits();
    await createBuildingTools(f.deps, resident, 'm1').run('propose_visit', visitInput);
    await createBuildingTools(f.deps, resident, 'm3').run('propose_visit', { ...visitInput, visitor_name: 'Otra Persona' });
    const out = await createBuildingTools(f.deps, resident, 'm4').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    expect(out).toMatch(/ya no está vigente/);
    expect(f.registered).toHaveLength(0);
    // la propuesta vigente sigue intacta y se confirma con su propio botón
    const ok = await createBuildingTools(f.deps, resident, 'm5').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m3`);
    expect(ok).toContain('Otra Persona');
    expect(f.registered).toHaveLength(1);
  });

  it('un segundo toque sobre el mismo botón no repite la acción', async () => {
    const f = withVisits();
    await createBuildingTools(f.deps, resident, 'm1').run('propose_visit', visitInput);
    await createBuildingTools(f.deps, resident, 'm2').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    const again = await createBuildingTools(f.deps, resident, 'm3').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    expect(again).toMatch(/ya no está vigente/);
    expect(f.registered).toHaveLength(1);
  });

  it('un botón con token sin ninguna propuesta pendiente se rechaza', async () => {
    const f = withVisits();
    const out = await createBuildingTools(f.deps, resident, 'm2').preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    expect(out).toMatch(/ya no está vigente/);
  });

  it('los botones plegados de mensajes antiguos (sin token) siguen funcionando', async () => {
    const f = withVisits();
    await createBuildingTools(f.deps, resident, 'm1').run('propose_visit', visitInput);
    const out = await createBuildingTools(f.deps, resident, 'm2').preempt!('Confirmar', CONFIRM_BUTTON_ID);
    expect(out).toContain('Visita registrada');
  });

  it('un "ok" suelto no cancela una reserva; "sí, confirmo" sí pasa la compuerta', async () => {
    const f = toolDeps();
    await f.state.setPending('t1', resident.waId, {
      kind: 'cancel_booking',
      proposedInTurn: 'm1',
      payload: { reservationId: 'r1', label: 'Gym', proposedInTurn: 'm1' },
    });
    const tools = createBuildingTools(f.deps, resident, 'm2');
    expect(await tools.preempt!('ok')).toMatch(/Sí, confirmo/);
    expect(await tools.preempt!('dale')).toMatch(/Sí, confirmo/);
    // la propuesta sigue pendiente (nada se ejecutó ni se limpió)
    expect(await f.state.getPending('t1', resident.waId, f.now)).not.toBeNull();
    const confirmed = await tools.preempt!('sí, confirmo');
    expect(confirmed ?? '').not.toMatch(/Sí, confirmo/);
  });
});

describe('W9 alertas urgentes', () => {
  const input = { location: 'Subsuelo 2', description: 'Fuga de agua' };

  it('la primera alerta crea el ticket de emergencia', async () => {
    const f = toolDeps();
    const out = await createBuildingTools(f.deps, resident, 'm1').run('send_urgent_alert', input);
    expect(out).toContain('emergencia registrada');
    expect(f.created).toHaveLength(1);
  });

  it(`una repetición dentro de ${URGENT_DEDUP_MINUTES} minutos no crea otro ticket`, async () => {
    const f = toolDeps({ tickets: [{ createdAt: new Date('2026-12-10T14:55:00.000Z') }] });
    const out = await createBuildingTools(f.deps, resident, 'm1').run('send_urgent_alert', input);
    expect(out).toMatch(/Ya registramos tu alerta/);
    expect(f.created).toHaveLength(0);
  });

  it('pasada la ventana de deduplicación se permite una nueva alerta', async () => {
    const f = toolDeps({ tickets: [{ createdAt: new Date('2026-12-10T14:30:00.000Z') }] });
    await createBuildingTools(f.deps, resident, 'm1').run('send_urgent_alert', input);
    expect(f.created).toHaveLength(1);
  });

  it(`al llegar a ${URGENT_MAX_PER_DAY} alertas en el día no se crean más y se indica llamar a guardianía`, async () => {
    const tickets = [8, 6, 4].map((h) => ({ createdAt: new Date(`2026-12-10T${String(15 - h).padStart(2, '0')}:00:00.000Z`) }));
    const f = toolDeps({ tickets });
    const out = await createBuildingTools(f.deps, resident, 'm1').run('send_urgent_alert', input);
    expect(out).toMatch(/llama directamente a guardianía/);
    expect(f.created).toHaveLength(0);
  });
});

describe('W7 botones', () => {
  it('confirmCancelButtons incluye el turno en ambos ids', () => {
    const [yes, no] = confirmCancelButtons('wamid.X');
    expect(yes!.id.endsWith(':wamid.X')).toBe(true);
    expect(no!.id.endsWith(':wamid.X')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// W8: sin fallos silenciosos
// ---------------------------------------------------------------------------------------------
describe('W8 sin fallback silencioso', () => {
  it('un error de base de datos al guardar el estado se propaga (no se pierde en memoria)', async () => {
    const state = new ConversationStateService({
      withTenant: async () => {
        throw new Error('db down');
      },
    } as never);
    await expect(
      state.setPending('t1', 'w', { kind: 'visit', proposedInTurn: 'm1', payload: {} }),
    ).rejects.toThrow('db down');
    await expect(state.getPending('t1', 'w')).rejects.toThrow('db down');
    await expect(state.isHandedOff('t1', 'w')).rejects.toThrow('db down');
    await expect(state.setHandoff('t1', 'w')).rejects.toThrow('db down');
  });

  it('con la tabla disponible el estado vive en la base, no en memoria', async () => {
    const rows = new Map<string, { pendingAction: unknown; pendingExpiresAt: Date | null }>();
    const delegate = {
      upsert: async (a: { create: { pendingAction: unknown; pendingExpiresAt: Date } }) => {
        rows.set('k', a.create);
      },
      findUnique: async () => rows.get('k') ?? null,
      updateMany: async () => {
        rows.delete('k');
      },
    };
    const state = new ConversationStateService({
      withTenant: async (_c: unknown, fn: (t: unknown) => Promise<unknown>) => fn({ waConversationState: delegate }),
    } as never);
    await state.setPending('t1', 'w', { kind: 'visit', proposedInTurn: 'm1', payload: { a: 1 } });
    expect(rows.size).toBe(1);
    expect((await state.getPending('t1', 'w'))?.proposedInTurn).toBe('m1');
    await state.clearPending('t1', 'w');
    expect(await state.getPending('t1', 'w')).toBeNull();
  });

  const body = (s: string) => Buffer.from(s, 'utf8');
  const signed = async (raw: string) => {
    const { createHmac } = await import('node:crypto');
    return 'sha256=' + createHmac('sha256', 'sec').update(body(raw)).digest('hex');
  };

  it('payload firmado pero con JSON inválido responde 200 y no llega al procesamiento', async () => {
    process.env['WA_APP_SECRET'] = 'sec';
    try {
      let handled = 0;
      const ctrl = new MessagingController({ handlePayload: async () => { handled += 1; } } as never);
      const raw = '{no es json';
      await expect(ctrl.receive({ rawBody: body(raw) }, await signed(raw))).resolves.toEqual({ ok: true });
      expect(handled).toBe(0);
    } finally {
      delete process.env['WA_APP_SECRET'];
    }
  });

  it('una firma inválida sigue rechazándose con 401', async () => {
    process.env['WA_APP_SECRET'] = 'sec';
    try {
      const ctrl = new MessagingController({ handlePayload: async () => undefined } as never);
      await expect(ctrl.receive({ rawBody: body('{}') }, 'sha256=00')).rejects.toMatchObject({ status: 401 });
    } finally {
      delete process.env['WA_APP_SECRET'];
    }
  });

  it('un JSON válido se procesa', async () => {
    process.env['WA_APP_SECRET'] = 'sec';
    try {
      let seen: unknown;
      const ctrl = new MessagingController({ handlePayload: async (p: unknown) => { seen = p; } } as never);
      const raw = '{"object":"x"}';
      await ctrl.receive({ rawBody: body(raw) }, await signed(raw));
      expect(seen).toEqual({ object: 'x' });
    } finally {
      delete process.env['WA_APP_SECRET'];
    }
  });
});

// ---------------------------------------------------------------------------------------------
// W10: estados de entrega
// ---------------------------------------------------------------------------------------------
describe('W10 estados de entrega de Meta', () => {
  const payload = (statuses: unknown[]) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { metadata: { phone_number_id: 'pn-1' }, statuses } }] }],
  });

  it('extrae sent, delivered, read y failed con su código de error', () => {
    const out = extractMessageStatuses(
      payload([
        { id: 'wamid.1', status: 'sent', timestamp: '1796138000' },
        { id: 'wamid.1', status: 'delivered', timestamp: '1796138001' },
        { id: 'wamid.1', status: 'read', timestamp: '1796138002' },
        { id: 'wamid.2', status: 'failed', timestamp: '1796138003', errors: [{ code: 131047, title: 'Re-engagement message' }] },
      ]),
    );
    expect(out.map((s) => s.status)).toEqual(['sent', 'delivered', 'read', 'failed']);
    expect(out[3]).toMatchObject({ waMessageId: 'wamid.2', errorCode: 131047, phoneNumberId: 'pn-1' });
  });

  it('ignora estados desconocidos o malformados y payloads ajenos', () => {
    expect(
      extractMessageStatuses(payload([{ id: 'x', status: 'deleted' }, { status: 'sent' }, 'basura', { id: 5, status: 'sent' }])),
    ).toEqual([]);
    expect(extractMessageStatuses({ object: 'page' })).toEqual([]);
    expect(extractMessageStatuses(null)).toEqual([]);
  });
});
