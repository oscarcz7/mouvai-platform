import { describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { type JobQueue } from '../../common/queue/job-queue.interface.js';
import { type PrismaService } from '../../common/prisma/prisma.service.js';

describe('HealthController', () => {
  it('returns ok on /health', () => {
    const prisma = { $queryRaw: vi.fn() } as unknown as PrismaService;
    const controller = new HealthController(prisma);
    const result = controller.health();
    expect(result.status).toBe('ok');
    expect(result.service).toBe('mouvai-api');
  });

  it('returns ready when database responds', async () => {
    const prisma = { $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]) } as unknown as PrismaService;
    const controller = new HealthController(prisma);
    const result = await controller.ready();
    expect(result.status).toBe('ready');
    expect(result.database).toBe('ok');
  });

  it('throws 503 when database is unreachable', async () => {
    const prisma = {
      $queryRaw: vi.fn().mockRejectedValue(new Error('connection refused')),
    } as unknown as PrismaService;
    const controller = new HealthController(prisma);
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('reports queue ok when the queue is running', async () => {
    const prisma = { $queryRaw: vi.fn().mockResolvedValue([1]) } as unknown as PrismaService;
    const queue = { isRunning: () => true } as unknown as JobQueue;
    const result = await new HealthController(prisma, queue).ready();
    expect(result.queue).toBe('ok');
  });

  it('returns 503 when the queue is down in a real (non-test) environment', async () => {
    const prisma = { $queryRaw: vi.fn().mockResolvedValue([1]) } as unknown as PrismaService;
    const queue = { isRunning: () => false } as unknown as JobQueue;
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('WORKER_ENABLED', 'true');
    try {
      await expect(new HealthController(prisma, queue).ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not fail on a down queue when running as test or without worker', async () => {
    const prisma = { $queryRaw: vi.fn().mockResolvedValue([1]) } as unknown as PrismaService;
    const queue = { isRunning: () => false } as unknown as JobQueue;
    const result = await new HealthController(prisma, queue).ready();
    expect(result.queue).toBe('down');
  });
});
