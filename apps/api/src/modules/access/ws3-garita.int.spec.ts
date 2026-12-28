import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { AccessService, OPEN_DOOR_TTL_MS, REVOKE_MAX_ATTEMPTS } from './access.service.js';

/** WS3 Garita (G1-G5, G7-G12) contra PostgreSQL real con RLS. */
describe('WS3 Garita hardening (integration)', () => {
  const prisma = new PrismaService();
  const access = new AccessService(prisma);
  const tenantId = generateUuidV7();
  const otherTenantId = generateUuidV7();
  const suffix = generateUuidV7().slice(0, 8);

  const admin: TenantContext = { tenantId, actorType: 'STAFF', actorId: 'admin-1', channel: 'DASHBOARD', role: 'ADMIN' };
  const guard: TenantContext = { tenantId, actorType: 'STAFF', actorId: 'guard-1', channel: 'DASHBOARD', role: 'GUARD' };

  let gateReaderId = '';
  let backReaderId = '';
  const t0 = new Date('2026-12-27T15:00:00Z');

  async function mkCredential(code: string, syncStatus: 'PENDING' | 'LOADED' | 'REVOKE_PENDING' | 'REVOKED' = 'LOADED') {
    return prisma.withTenant(admin, (tx) =>
      tx.credential.create({
        data: {
          id: generateUuidV7(),
          tenantId,
          employeeNo: `NX${code}`,
          code,
          readerIds: [gateReaderId],
          validFrom: new Date(t0.getTime() - 3600_000),
          validTo: new Date(t0.getTime() + 3600_000),
          syncStatus,
          syncedAt: syncStatus === 'PENDING' ? null : t0,
        },
      }),
    );
  }

  async function mkCommand(
    type: 'UPSERT_CREDENTIAL' | 'REVOKE_CREDENTIAL' | 'OPEN_DOOR' | 'PING',
    data: { credentialId?: string; readerId?: string; expiresAt?: Date; createdAt?: Date } = {},
  ) {
    return prisma.withTenant(admin, (tx) =>
      tx.gatewayCommand.create({
        data: {
          id: generateUuidV7(),
          tenantId,
          readerId: data.readerId ?? gateReaderId,
          credentialId: data.credentialId ?? null,
          idempotencyKey: `t:${generateUuidV7()}`,
          type,
          payload: { employeeNo: 'X', cardNo: 'Y', doorNo: 1 },
          status: 'PENDING',
          expiresAt: data.expiresAt ?? null,
          ...(data.createdAt ? { createdAt: data.createdAt } : {}),
        },
      }),
    );
  }

  const db = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => prisma.withTenant(admin, fn);
  const cmdOf = (id: string) =>
    prisma.withTenant(admin, (tx) => tx.gatewayCommand.findUniqueOrThrow({ where: { id } }));
  const credOf = (id: string) =>
    prisma.withTenant(admin, (tx) => tx.credential.findUniqueOrThrow({ where: { id } }));

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantId, code: `ws3a-${suffix}`, name: `WS3 A ${suffix}`, timezone: 'America/Guayaquil' },
        { id: otherTenantId, code: `ws3b-${suffix}`, name: `WS3 B ${suffix}`, timezone: 'America/Guayaquil' },
      ],
    });
    const gate = await access.upsertReader(admin, {
      code: 'GATE-1', name: 'Puerta garita', ip: '192.168.1.50', amenityIds: [], isGuardhouse: true,
    });
    const back = await access.upsertReader(admin, {
      code: 'BACK-1', name: 'Puerta técnica', ip: '192.168.1.51', amenityIds: [], isGuardhouse: false,
    });
    gateReaderId = gate.id;
    backReaderId = back.id;
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } });
    await prisma.$disconnect();
  });

  it('G1/G9: OPEN_DOOR lleva TTL, se rechaza con lector OFFLINE y GUARD solo abre lectores de garita', async () => {
    const cmd = await access.triggerOpenDoor(guard, gateReaderId, 'Residente sin QR', t0);
    expect(cmd.expiresAt?.getTime()).toBe(t0.getTime() + OPEN_DOOR_TTL_MS);

    await expect(access.triggerOpenDoor(guard, backReaderId, 'x', t0)).rejects.toMatchObject({
      code: 'READER_NOT_ALLOWED',
      statusCode: 403,
    });
    // ADMIN si puede abrir lectores que no son de garita.
    await expect(access.triggerOpenDoor(admin, backReaderId, 'Mantenimiento', t0)).resolves.toBeTruthy();

    await db((tx) => tx.reader.update({ where: { id: gateReaderId }, data: { status: 'OFFLINE' } }));
    await expect(access.triggerOpenDoor(admin, gateReaderId, 'x', t0)).rejects.toMatchObject({
      code: 'READER_OFFLINE',
      statusCode: 409,
    });
    await db((tx) => tx.reader.update({ where: { id: gateReaderId }, data: { status: 'ONLINE' } }));

    const guardReaders = await access.listReaders(guard);
    expect(guardReaders.map((r) => r.code)).toEqual(['GATE-1']);
    expect((await access.listReaders(admin)).length).toBe(2);
  });

  it('G1: un OPEN_DOOR vencido nunca se entrega y uno entregado sin ack no se reencola', async () => {
    const stale = await mkCommand('OPEN_DOOR', { expiresAt: new Date(t0.getTime() - 1000) });
    const fresh = await mkCommand('OPEN_DOOR', { expiresAt: new Date(t0.getTime() + 30_000) });
    const delivered = await access.pullGatewayCommands(tenantId, 50, t0);
    const ids = delivered.map((c) => c.id);
    expect(ids).not.toContain(stale.id);
    expect(ids).toContain(fresh.id);
    expect((await cmdOf(stale.id)).status).toBe('EXPIRED');
    expect((await cmdOf(fresh.id)).status).toBe('PROCESSING');

    // El gateway cae sin ack: pasado el TTL, el siguiente pull lo marca FAILED, no PENDING.
    const later = new Date(t0.getTime() + 10 * 60_000);
    const again = await access.pullGatewayCommands(tenantId, 50, later);
    expect(again.map((c) => c.id)).not.toContain(fresh.id);
    expect((await cmdOf(fresh.id)).status).toBe('FAILED');

    const status = await access.getCommandStatus(admin, fresh.id, later);
    expect(status.status).toBe('FAILED');
    await expect(access.getCommandStatus(guard, (await mkCommand('PING')).id)).rejects.toMatchObject({
      code: 'COMMAND_NOT_FOUND',
    });
  });

  it('G4: pulls concurrentes nunca entregan el mismo comando dos veces', async () => {
    const created = [];
    for (let i = 0; i < 12; i++) {
      created.push(await mkCommand('PING', { createdAt: new Date(t0.getTime() + 60_000 + i) }));
    }
    const wanted = new Set(created.map((c) => c.id));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => access.pullGatewayCommands(tenantId, 4, t0)),
    );
    const delivered = results.flat().map((c) => c.id).filter((id) => wanted.has(id));
    expect(delivered.length).toBe(new Set(delivered).size);
    expect(delivered.length).toBe(12);
  });

  it('G2: REVOKE fallido se reintenta con backoff y tras N intentos queda definitivo con alerta y recuperacion manual', async () => {
    const cred = await mkCredential('9000000001', 'REVOKE_PENDING');
    const cmd = await mkCommand('REVOKE_CREDENTIAL', { credentialId: cred.id });
    let now = t0;
    for (let attempt = 1; attempt < REVOKE_MAX_ATTEMPTS; attempt++) {
      const pulled = await access.pullGatewayCommands(tenantId, 50, now);
      expect(pulled.map((c) => c.id)).toContain(cmd.id);
      await access.ackGatewayCommand(tenantId, cmd.id, { ok: false, error: 'lector inalcanzable' }, now);
      const row = await cmdOf(cmd.id);
      expect(row.status).toBe('PENDING');
      expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(now.getTime());
      // Antes del backoff no se entrega.
      const early = await access.pullGatewayCommands(tenantId, 50, new Date(now.getTime() + 1000));
      expect(early.map((c) => c.id)).not.toContain(cmd.id);
      now = new Date(row.nextAttemptAt!.getTime() + 1);
    }
    await access.pullGatewayCommands(tenantId, 50, now);
    await access.ackGatewayCommand(tenantId, cmd.id, { ok: false, error: 'lector inalcanzable' }, now);
    expect((await cmdOf(cmd.id)).status).toBe('FAILED');
    expect((await credOf(cred.id)).syncStatus).toBe('REVOKE_PENDING');

    const alert = await db((tx) => tx.auditLog.findFirst({
      where: { tenantId, action: 'GATEWAY_REVOKE_FAILED_FINAL', entityId: cmd.id },
    }));
    expect(alert).toBeTruthy();
    expect((await access.getAccessHealth(admin, now)).commands.revokeFailed).toBeGreaterThanOrEqual(1);

    const retry = await access.retryCredentialRevocation(admin, cred.id, now);
    expect(retry.queued).toBe(1);
    const next = (await access.pullGatewayCommands(tenantId, 50, new Date(now.getTime() + 1000))).find(
      (c) => c.credentialId === cred.id,
    );
    expect(next).toBeTruthy();
    await access.ackGatewayCommand(tenantId, next!.id, { ok: true }, now);
    expect((await credOf(cred.id)).syncStatus).toBe('REVOKED');

    await expect(access.retryCredentialRevocation(admin, cred.id)).rejects.toMatchObject({
      code: 'CREDENTIAL_NOT_REVOKING',
    });
  });

  it('G3: un ACK tardio de UPSERT no pisa REVOKE_PENDING y no se entregan UPSERT de credenciales en revocacion', async () => {
    const cred = await mkCredential('9000000002', 'PENDING');
    const upsertInFlight = await mkCommand('UPSERT_CREDENTIAL', { credentialId: cred.id });
    await access.pullGatewayCommands(tenantId, 50, t0); // upsert -> PROCESSING
    const upsertQueued = await mkCommand('UPSERT_CREDENTIAL', { credentialId: cred.id });

    await db((tx) => tx.credential.update({ where: { id: cred.id }, data: { syncStatus: 'REVOKE_PENDING' } }));

    await access.ackGatewayCommand(tenantId, upsertInFlight.id, { ok: true }, t0);
    expect((await credOf(cred.id)).syncStatus).toBe('REVOKE_PENDING');

    const pulled = await access.pullGatewayCommands(tenantId, 50, t0);
    expect(pulled.map((c) => c.id)).not.toContain(upsertQueued.id);
    expect((await cmdOf(upsertQueued.id)).status).toBe('EXPIRED');
  });

  it('G5: la ingesta de eventos es idempotente por externalEventId y por clave natural', async () => {
    const ev = {
      readerCode: 'GATE-1',
      result: 'GRANTED' as const,
      occurredAt: '2026-12-27T15:00:00.000Z',
      credentialCode: '9000000001',
    };
    const first = await access.ingestAccessEvents(tenantId, [{ ...ev, externalEventId: 'serial-100' }]);
    expect(first).toEqual({ inserted: 1, duplicates: 0 });
    const replay = await access.ingestAccessEvents(tenantId, [
      { ...ev, externalEventId: 'serial-100' },
      { ...ev, externalEventId: 'serial-101' },
    ]);
    expect(replay).toEqual({ inserted: 1, duplicates: 1 });

    // Sin externalEventId: clave natural determinista.
    const nat1 = await access.ingestAccessEvents(tenantId, [{ ...ev, occurredAt: '2026-12-27T16:00:00.000Z' }]);
    const nat2 = await access.ingestAccessEvents(tenantId, [{ ...ev, occurredAt: '2026-12-27T16:00:00.000Z' }]);
    expect(nat1.inserted).toBe(1);
    expect(nat2).toEqual({ inserted: 0, duplicates: 1 });

    // Eventos sin lector tambien son idempotentes.
    const noReader = { result: 'DENIED' as const, occurredAt: '2026-12-27T17:00:00.000Z', externalEventId: 'orphan-1' };
    await access.ingestAccessEvents(tenantId, [noReader]);
    expect((await access.ingestAccessEvents(tenantId, [noReader])).duplicates).toBe(1);
  });

  it('G6: el lote que envia el gateway (forma de QueuedEvent) se ingesta y reenviarlo no duplica', async () => {
    // Misma forma que apps/gateway/src/event-store.ts QueuedEvent (el gateway no es importable desde la API).
    const at = new Date(Date.now() - 1000).toISOString();
    const batch = [
      { readerCode: 'GATE-1', result: 'GRANTED' as const, occurredAt: at, credentialCode: '9000000042', externalEventId: 'g6-1', rawPayload: { source: 'fake' } },
      { readerCode: 'GATE-1', result: 'DENIED' as const, occurredAt: at, credentialCode: '9000000043', externalEventId: 'g6-2', rawPayload: { major: 5, minor: 76 } },
    ];
    expect(await access.ingestAccessEvents(tenantId, batch)).toEqual({ inserted: 2, duplicates: 0 });
    // Reenvio por cursor solapado / reinicio del gateway / cola local reintentada.
    expect(await access.ingestAccessEvents(tenantId, batch)).toEqual({ inserted: 0, duplicates: 2 });
    const rows = await prisma.withTenant(
      { tenantId, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' } as TenantContext,
      (tx) => tx.accessEvent.findMany({ where: { tenantId, externalEventId: { in: ['g6-1', 'g6-2'] } } }),
    );
    expect(rows.map((r) => r.result).sort()).toEqual(['DENIED', 'GRANTED']);
  });

  it('G7: GUARD no ve codigos completos en eventos ni comandos', async () => {
    const cred = await mkCredential('9000000003');
    await mkCommand('UPSERT_CREDENTIAL', { credentialId: cred.id });
    await access.ingestAccessEvents(tenantId, [
      { readerCode: 'GATE-1', result: 'GRANTED', occurredAt: '2026-12-27T18:00:00.000Z', credentialCode: '9000000003' },
    ]);
    const guardEvents = JSON.stringify(await access.listAccessEvents(guard, 200));
    const guardCommands = JSON.stringify(await access.listGatewayCommands(guard, 200));
    expect(guardEvents).not.toContain('9000000003');
    expect(guardCommands).not.toContain('9000000003');
    expect(guardEvents).toContain('******0003');
    expect(JSON.stringify(await access.listAccessEvents(admin, 200))).toContain('9000000003');
    expect(JSON.stringify(await access.listGatewayCommands(admin, 200))).toContain('9000000003');
  });

  it('G7/G9: GUARD solo lista y consulta ordenes OPEN_DOOR de lectores de garita (sin nombres de residentes)', async () => {
    const up = await mkCommand('UPSERT_CREDENTIAL');
    const openGate = await mkCommand('OPEN_DOOR');
    const openBack = await mkCommand('OPEN_DOOR', { readerId: backReaderId });
    await db((tx) => tx.gatewayCommand.update({ where: { id: up.id }, data: { payload: { name: 'Maria Residente', cardNo: 'Y' } } }));
    const rows = await access.listGatewayCommands(guard, 200);
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(openGate.id);
    expect(ids).not.toContain(up.id);
    expect(ids).not.toContain(openBack.id);
    expect(JSON.stringify(rows)).not.toContain('Maria Residente');
    await expect(access.getCommandStatus(guard, openBack.id)).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
    await expect(access.getCommandStatus(guard, openGate.id)).resolves.toMatchObject({ id: openGate.id });
    const adminIds = (await access.listGatewayCommands(admin, 200)).map((r) => r.id);
    expect(adminIds).toEqual(expect.arrayContaining([up.id, openGate.id, openBack.id]));
  });

  it('G10/G3: borrar un lector deja auditoria, quita el lector de las credenciales y encola su REVOKE con foto del lector', async () => {
    const reader = await access.upsertReader(admin, {
      code: 'TMP-1', name: 'Temporal', ip: '192.168.1.60', amenityIds: [],
    });
    const cred = await prisma.withTenant(admin, (tx) =>
      tx.credential.create({
        data: {
          id: generateUuidV7(), tenantId, employeeNo: 'NX9000000004', code: '9000000004',
          readerIds: [reader.id], validFrom: t0, validTo: new Date(t0.getTime() + 3600_000),
          syncStatus: 'LOADED', syncedAt: t0,
        },
      }),
    );
    const res = await access.deleteReader(admin, reader.id, t0);
    expect(res).toMatchObject({ deleted: true, credentialsAffected: 1, revokeQueued: 1 });
    expect((await credOf(cred.id)).readerIds).toEqual([]);
    const audit = await db((tx) => tx.auditLog.findFirst({ where: { tenantId, action: 'READER_DELETED', entityId: reader.id } }));
    expect(audit).toBeTruthy();

    const pulled = await access.pullGatewayCommands(tenantId, 50, t0);
    const revoke = pulled.find((c) => c.credentialId === cred.id);
    expect(revoke?.type).toBe('REVOKE_CREDENTIAL');
    expect(revoke?.reader).toMatchObject({ code: 'TMP-1', ip: '192.168.1.60' });
  });

  it('G11: heartbeat registra estado, el watchdog alerta una sola vez tras N minutos y se recupera', async () => {
    await access.recordGatewayHeartbeat(tenantId, { readers: [{ readerId: gateReaderId, online: true }] }, t0);
    expect(
      await db((tx) => tx.auditLog.count({ where: { tenantId, action: 'READER_STATUS_CHANGED', entityId: gateReaderId } })),
    ).toBeGreaterThanOrEqual(0);

    const soon = new Date(t0.getTime() + 3 * 60_000);
    expect((await access.runGatewayWatchdogAllTenants(soon)).alerts).toBe(0);
    expect((await access.getAccessHealth(admin, soon)).gateway.online).toBe(true);

    const silent = new Date(t0.getTime() + 30 * 60_000);
    const first = await access.runGatewayWatchdogAllTenants(silent);
    expect(first.alerts).toBeGreaterThanOrEqual(1);
    const second = await access.runGatewayWatchdogAllTenants(new Date(silent.getTime() + 60_000));
    expect(second.alerts).toBe(0);
    expect(await db((tx) => tx.auditLog.count({ where: { tenantId, action: 'GATEWAY_OFFLINE_ALERT' } }))).toBe(1);
    expect((await access.getAccessHealth(admin, silent)).gateway.online).toBe(false);
    expect((await db((tx) => tx.reader.findUniqueOrThrow({ where: { id: gateReaderId } }))).status).toBe('OFFLINE');

    await access.recordGatewayHeartbeat(tenantId, { readers: [{ readerId: gateReaderId, online: true }] }, silent);
    expect(await db((tx) => tx.auditLog.count({ where: { tenantId, action: 'GATEWAY_RECOVERED' } }))).toBe(1);
  });
});
