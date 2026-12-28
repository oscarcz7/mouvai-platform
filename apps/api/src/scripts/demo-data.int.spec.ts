import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7 } from '@mouvai/domain';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { seedDemoTenant } from './demo-data.js';

describe('seedDemoTenant (integración)', () => {
  const prisma = new PrismaService();
  const code = `smoke-${generateUuidV7().slice(0, 8)}`;
  const emailDomain = `${code}.mouvai.test`;

  beforeAll(async () => {
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.staffUser.deleteMany({ where: { email: { endsWith: `@${emailDomain}` } } });
    await prisma.tenant.deleteMany({ where: { code } });
    await prisma.$disconnect();
  });

  it('es idempotente: la segunda corrida no duplica unidades, residentes ni usuarios', async () => {
    const first = await seedDemoTenant(prisma, { code, emailDomain, password: 'Demo-Passw0rd-xyz', readerIp: '10.77.0.50' });
    expect(first.units).toHaveLength(2);
    expect(first.persons).toHaveLength(2);
    expect(first.staff.every((s) => s.created && s.password)).toBe(true);
    expect(first.readerId).toBeTruthy();

    const second = await seedDemoTenant(prisma, { code, emailDomain, password: 'Demo-Passw0rd-xyz', readerIp: '10.77.0.50' });
    expect(second.tenantId).toBe(first.tenantId);
    expect(second.units.map((u) => u.id).sort()).toEqual(first.units.map((u) => u.id).sort());
    expect(second.staff.every((s) => !s.created && s.password === null)).toBe(true);
    expect(await prisma.staffUser.count({ where: { email: { endsWith: `@${emailDomain}` } } })).toBe(3);
  });

  it('respeta shortNoticeAdvanceMinutes (smoke nocturno) y por defecto usa 60', async () => {
    const first = await seedDemoTenant(prisma, { code, emailDomain, password: 'Demo-Passw0rd-xyz', shortNoticeAdvanceMinutes: 5 });
    const read = () =>
      prisma.withTenant(
        { tenantId: first.tenantId, actorType: 'SYSTEM', actorId: 'test', channel: 'DASHBOARD', role: 'SUPERADMIN' },
        (tx) => tx.tenantSettings.findFirst({ where: { tenantId: first.tenantId }, select: { shortNoticeAdvanceMinutes: true } }),
      );
    expect((await read())?.shortNoticeAdvanceMinutes).toBe(5);
    await seedDemoTenant(prisma, { code, emailDomain, password: 'Demo-Passw0rd-xyz' });
    expect((await read())?.shortNoticeAdvanceMinutes).toBe(60);
  });

  it('rechaza códigos que no son de demostración (no toca el edificio real)', async () => {
    await expect(seedDemoTenant(prisma, { code: 'noah' })).rejects.toThrow(/demostración/);
  });
});
