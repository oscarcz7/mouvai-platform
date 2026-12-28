import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InboundService } from './inbound.service.js';
import { WaPolicyService } from './wa-policy.service.js';

describe('WS5 WhatsApp policy, usage and delivery statuses (PostgreSQL real, RLS)', () => {
  const prisma = new PrismaService();
  const policy = new WaPolicyService(prisma);
  const suffix = generateUuidV7().slice(0, 8);
  const tenantA = generateUuidV7();
  const tenantB = generateUuidV7();
  const phoneA = `wa-pol-a-${suffix}`;
  const ctxA: TenantContext = { tenantId: tenantA, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };
  const ctxB: TenantContext = { tenantId: tenantB, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };
  const inbound = new InboundService(prisma, {
    start: async () => undefined,
    stop: async () => undefined,
    enqueue: async () => 'job',
    work: async () => undefined,
    schedule: async () => undefined,
  } as never);
  const waId = '593900000077';

  async function insertMessage(
    ctx: TenantContext,
    id: string,
    direction: 'INBOUND' | 'OUTBOUND',
    ageSeconds: number,
    messageType = 'text',
  ) {
    await prisma.withTenant(ctx, (tx) =>
      tx.$executeRaw`INSERT INTO wa_messages (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp, received_at)
        VALUES (${generateUuidV7()}::uuid, ${ctx.tenantId}::uuid, ${id}, ${direction}, ${waId}, ${messageType}, 'x', ${new Date()},
          ${new Date(Date.now() - ageSeconds * 1000)})`,
    );
  }

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantA, code: `wa-pol-a-${suffix}`, name: 'WA Pol A', whatsappPhoneNumberId: phoneA, timezone: 'America/Guayaquil' },
        { id: tenantB, code: `wa-pol-b-${suffix}`, name: 'WA Pol B', whatsappPhoneNumberId: `wa-pol-b-${suffix}` },
      ],
    });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
  });

  it('acumula el consumo diario de tokens por residente y día', async () => {
    const day = '2026-12-10';
    expect(await policy.tokensUsedToday(tenantA, waId, day)).toBe(0);
    await policy.recordUsage(tenantA, waId, day, { inputTokens: 700, outputTokens: 50 });
    await policy.recordUsage(tenantA, waId, day, { inputTokens: 200, outputTokens: 50 });
    expect(await policy.tokensUsedToday(tenantA, waId, day)).toBe(1000);
    expect(await policy.tokensUsedToday(tenantA, waId, '2026-12-11')).toBe(0);
    expect(await policy.tokensUsedToday(tenantA, '593911111111', day)).toBe(0);
  });

  it('el consumo de un edificio es invisible para otro (RLS)', async () => {
    const seenByB = await prisma.withTenant(ctxB, (tx) => tx.waUsageDaily.count());
    expect(seenByB).toBe(0);
    const seenByA = await prisma.withTenant(ctxA, (tx) => tx.waUsageDaily.count());
    expect(seenByA).toBe(1);
    expect(await policy.tokensUsedToday(tenantB, waId, '2026-12-10')).toBe(0);
  });

  it('los límites por edificio salen de tenant_settings y tienen valores por defecto', async () => {
    const defaults = await policy.getLimits(tenantA);
    expect(defaults).toEqual({ handoffMinutes: 120, ratePerMinute: 8, dailyTokenCap: 60000 });
  });

  it('cuenta los mensajes entrantes del último minuto para el límite por remitente', async () => {
    for (let i = 0; i < 4; i++) await insertMessage(ctxA, `wamid.rate.${i}`, 'INBOUND', 5);
    await insertMessage(ctxA, 'wamid.rate.old', 'INBOUND', 600);
    expect(await policy.isRateLimited(tenantA, waId, 3)).toBe(true);
    expect(await policy.isRateLimited(tenantA, waId, 4)).toBe(false);
    expect(await policy.isRateLimited(tenantB, waId, 0)).toBe(false);
  });

  it('detecta si el aviso fijo ya se envió en el último minuto', async () => {
    expect(await policy.noticeRecentlySent(tenantA, waId)).toBe(false);
    await insertMessage(ctxA, 'wamid.notice.1', 'OUTBOUND', 10, 'notice');
    expect(await policy.noticeRecentlySent(tenantA, waId)).toBe(true);
  });

  it('la ventana de 24 h está abierta solo si el residente escribió en ese lapso', async () => {
    expect(await policy.isWithinServiceWindow(tenantA, waId)).toBe(true);
    expect(await policy.isWithinServiceWindow(tenantA, '593922222222')).toBe(false);
    expect(await policy.isWithinServiceWindow(tenantB, waId)).toBe(false);
    const future = new Date(Date.now() + 25 * 3600_000);
    expect(await policy.isWithinServiceWindow(tenantA, waId, future)).toBe(false);
  });

  const statusPayload = (id: string, status: string, ts: number, errors?: unknown[]) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: phoneA },
              statuses: [{ id, status, timestamp: String(ts), ...(errors ? { errors } : {}) }],
            },
          },
        ],
      },
    ],
  });
  const deliveryOf = (id: string) =>
    prisma.withTenant(ctxA, (tx) =>
      tx.waMessage.findFirst({
        where: { waMessageId: id },
        select: { deliveryStatus: true, deliveryErrorCode: true },
      }),
    );

  it('registra el estado de entrega y solo avanza (sent < delivered < read)', async () => {
    await insertMessage(ctxA, 'wamid.out.1', 'OUTBOUND', 30);
    expect((await inbound.handlePayload(statusPayload('wamid.out.1', 'sent', 1796138000))).statuses).toBe(1);
    expect((await deliveryOf('wamid.out.1'))?.deliveryStatus).toBe('sent');
    await inbound.handlePayload(statusPayload('wamid.out.1', 'read', 1796138002));
    expect((await deliveryOf('wamid.out.1'))?.deliveryStatus).toBe('read');
    // un "delivered" tardío no retrocede el estado
    const late = await inbound.handlePayload(statusPayload('wamid.out.1', 'delivered', 1796138001));
    expect(late.statuses).toBe(0);
    expect((await deliveryOf('wamid.out.1'))?.deliveryStatus).toBe('read');
  });

  it('un fallo de entrega guarda el código de Meta y deja auditoría', async () => {
    await insertMessage(ctxA, 'wamid.out.2', 'OUTBOUND', 30);
    await inbound.handlePayload(
      statusPayload('wamid.out.2', 'failed', 1796138003, [{ code: 131047, title: 'Re-engagement message' }]),
    );
    expect(await deliveryOf('wamid.out.2')).toEqual({ deliveryStatus: 'failed', deliveryErrorCode: 131047 });
    const audits = await prisma.withTenant(ctxA, (tx) => tx.auditLog.count({ where: { action: 'WA_DELIVERY_FAILED' } }));
    expect(audits).toBe(1);
  });

  it('ignora estados de mensajes desconocidos y de otros números de WhatsApp', async () => {
    const res = await inbound.handlePayload(statusPayload('wamid.no-existe', 'delivered', 1796138004));
    expect(res.statuses).toBe(0);
    const other = statusPayload('wamid.out.1', 'read', 1796138005);
    (other.entry[0]!.changes[0]!.value.metadata as { phone_number_id: string }).phone_number_id = 'desconocido';
    expect((await inbound.handlePayload(other)).statuses).toBe(0);
  });

  it('el claim de procesamiento es atómico: solo un worker reclama el mensaje', async () => {
    await insertMessage(ctxA, 'wamid.claim.1', 'INBOUND', 1);
    const claim = () =>
      prisma.withTenant(ctxA, (tx) =>
        tx.$queryRaw<Array<{ wa_message_id: string }>>`UPDATE wa_messages SET processing_at = now()
          WHERE wa_message_id = 'wamid.claim.1' AND direction = 'INBOUND' AND processed_at IS NULL
            AND (processing_at IS NULL OR processing_at < now() - make_interval(mins => 4))
          RETURNING wa_message_id`,
      );
    const [a, b] = await Promise.all([claim(), claim()]);
    expect(a.length + b.length).toBe(1);
    expect((await claim()).length).toBe(0);
  });
});
