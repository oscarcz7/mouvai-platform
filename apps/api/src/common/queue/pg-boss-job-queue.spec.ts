import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isWorkerEnabled } from './job-queue.interface.js';
import { PgBossJobQueue } from './pg-boss-job-queue.service.js';

const SAVED = { NODE_ENV: process.env['NODE_ENV'], WORKER_ENABLED: process.env['WORKER_ENABLED'] };

function fakeBoss() {
  return {
    createQueue: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue('job-1'),
    work: vi.fn().mockResolvedValue('w'),
    schedule: vi.fn().mockResolvedValue(undefined),
  };
}

describe('isWorkerEnabled', () => {
  it('es true por defecto y false solo con WORKER_ENABLED=false', () => {
    expect(isWorkerEnabled({})).toBe(true);
    expect(isWorkerEnabled({ WORKER_ENABLED: 'true' })).toBe(true);
    expect(isWorkerEnabled({ WORKER_ENABLED: 'FALSE' })).toBe(false);
  });
});

describe('PgBossJobQueue (WS7/O4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('encolar sin cola iniciada registra un error en vez de descartar en silencio', async () => {
    process.env['NODE_ENV'] = 'production';
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const queue = new PgBossJobQueue();
    await expect(queue.enqueue('wa.inbound', { tenantId: 't' })).resolves.toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('queue.enqueue_dropped');
  });

  it('reenvía singletonKey al encolar', async () => {
    const queue = new PgBossJobQueue();
    const boss = fakeBoss();
    (queue as unknown as { boss: unknown }).boss = boss;
    await queue.enqueue('q', { a: 1 }, { singletonKey: 'k1' });
    expect(boss.send).toHaveBeenCalledWith('q', { a: 1 }, expect.objectContaining({ singletonKey: 'k1' }));
  });

  it('con WORKER_ENABLED=false no registra workers ni crons, pero sí encola', async () => {
    process.env['WORKER_ENABLED'] = 'false';
    const queue = new PgBossJobQueue();
    const boss = fakeBoss();
    (queue as unknown as { boss: unknown }).boss = boss;
    await queue.work('q', async () => undefined);
    await queue.schedule('q', '*/5 * * * *');
    expect(boss.work).not.toHaveBeenCalled();
    expect(boss.schedule).not.toHaveBeenCalled();
    await queue.enqueue('q', {});
    expect(boss.send).toHaveBeenCalled();
  });

  it('con worker habilitado registra el worker y el cron con singletonKey', async () => {
    delete process.env['WORKER_ENABLED'];
    const queue = new PgBossJobQueue();
    const boss = fakeBoss();
    (queue as unknown as { boss: unknown }).boss = boss;
    await queue.work('q', async () => undefined);
    await queue.schedule('q', '*/5 * * * *');
    expect(boss.work).toHaveBeenCalledTimes(1);
    expect(boss.schedule).toHaveBeenCalledWith('q', '*/5 * * * *', {}, expect.objectContaining({ singletonKey: 'cron:q' }));
  });
});
