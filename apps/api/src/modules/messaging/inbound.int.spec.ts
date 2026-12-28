import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InboundService } from './inbound.service.js';

const sample = (phoneNumberId: string, ids: string[]) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            metadata: { phone_number_id: phoneNumberId },
            messages: ids.map((id, i) => ({
              from: '593900000001',
              id,
              timestamp: String(1796138000 + i),
              type: 'text',
              text: { body: `mensaje ${id}` },
            })),
          },
        },
      ],
    },
  ],
});

describe('WhatsApp inbound storage (idempotent, RLS)', () => {
  const prisma = new PrismaService();
  const suffix = generateUuidV7().slice(0, 8);
  const tenantA = generateUuidV7();
  const tenantB = generateUuidV7();
  const phoneA = `wa-a-${suffix}`;
  const enqueued: Array<{ queueName: string; payload: unknown; options?: Record<string, unknown> }> = [];
  const queue = {
    start: async () => undefined,
    stop: async () => undefined,
    enqueue: async (queueName: string, payload: unknown, options?: Record<string, unknown>) => {
      enqueued.push({ queueName, payload, ...(options ? { options } : {}) });
      return 'job';
    },
    work: async () => undefined,
    schedule: async () => undefined,
  };
  const service = new InboundService(prisma, queue as never);
  const ctxA: TenantContext = { tenantId: tenantA, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };
  const ctxB: TenantContext = { tenantId: tenantB, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantA, code: `wa-a-${suffix}`, name: 'WA A', whatsappPhoneNumberId: phoneA },
        { id: tenantB, code: `wa-b-${suffix}`, name: 'WA B', whatsappPhoneNumberId: `wa-b-${suffix}` },
      ],
    });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
  });

  it('stores each Meta message once, even when the webhook is delivered twice', async () => {
    const first = await service.handlePayload(sample(phoneA, ['wamid.1', 'wamid.2']));
    expect(first).toEqual({ received: 2, stored: 2, unknownNumber: 0, statuses: 0 });
    const again = await service.handlePayload(sample(phoneA, ['wamid.1', 'wamid.2', 'wamid.3']));
    expect(again).toEqual({ received: 3, stored: 1, unknownNumber: 0, statuses: 0 });

    const rows = await prisma.withTenant(ctxA, (tx) => tx.waMessage.findMany({ orderBy: { waMessageId: 'asc' } }));
    expect(rows.map((r) => r.waMessageId)).toEqual(['wamid.1', 'wamid.2', 'wamid.3']);
    // one queue job per newly stored message only
    expect(enqueued.filter((e) => e.queueName === 'wa-inbound')).toHaveLength(3);
    // WS5/W1: every job carries the explicit retry + dead-letter policy
    expect(enqueued.every((e) => e.options?.['retryLimit'] === 3 && e.options?.['retryBackoff'] === true)).toBe(true);
    expect(enqueued[0]!.options?.['deadLetter']).toBe('wa-inbound.dead');
  });

  it('drops messages for an unknown phone number without storing anything', async () => {
    const before = enqueued.length;
    const res = await service.handlePayload(sample('numero-desconocido', ['wamid.x']));
    expect(res).toEqual({ received: 1, stored: 0, unknownNumber: 1, statuses: 0 });
    expect(enqueued.length).toBe(before);
  });

  it("keeps each building's messages invisible to the other (RLS)", async () => {
    const seenByB = await prisma.withTenant(ctxB, (tx) => tx.waMessage.count());
    expect(seenByB).toBe(0);
    const seenByA = await prisma.withTenant(ctxA, (tx) => tx.waMessage.count());
    expect(seenByA).toBe(3);
  });
});

describe('WhatsApp inbound: cola caída en arranque en frío (WS7/O4)', () => {
  const prisma = new PrismaService();
  const suffix = generateUuidV7().slice(0, 8);
  const tenantC = generateUuidV7();
  const phoneC = `wa-c-${suffix}`;
  const failingQueue = {
    start: async () => undefined,
    stop: async () => undefined,
    enqueue: async () => {
      throw new Error('boss no iniciado');
    },
    work: async () => undefined,
    schedule: async () => undefined,
  };
  const service = new InboundService(prisma, failingQueue as never);

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: tenantC, code: `wa-c-${suffix}`, name: 'WA C', whatsappPhoneNumberId: phoneC } });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantC } });
    await prisma.$disconnect();
  });

  it('guarda el mensaje y no falla el webhook si encolar lanza (Meta recibe 200)', async () => {
    const res = await service.handlePayload(sample(phoneC, ['wamid.cold']));
    expect(res.stored).toBe(1);
    const ctx: TenantContext = { tenantId: tenantC, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };
    const rows = await prisma.withTenant(ctx, (tx) => tx.waMessage.count());
    expect(rows).toBe(1);
  });
});
