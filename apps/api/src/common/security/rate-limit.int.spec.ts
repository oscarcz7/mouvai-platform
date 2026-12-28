import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../prisma/prisma.service.js';
import { PostgresRateLimitStore } from './rate-limit.js';

describe('PostgresRateLimitStore (integración)', () => {
  const prisma = new PrismaService();
  const key = `test:${Date.now()}:${Math.random()}`;

  beforeAll(async () => {
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.rateLimitBucket.deleteMany({ where: { key: { startsWith: 'test:' } } });
    await prisma.$disconnect();
  });

  it('cuenta de forma compartida, bloquea sobre el límite y reinicia al vencer la ventana', async () => {
    const store = new PostgresRateLimitStore(prisma);
    expect(await store.hit(key, 2, 1500)).toBe(0);
    expect(await store.hit(key, 2, 1500)).toBe(0);
    expect(await store.hit(key, 2, 1500)).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 1700));
    expect(await store.hit(key, 2, 1500)).toBe(0);
  });
});
