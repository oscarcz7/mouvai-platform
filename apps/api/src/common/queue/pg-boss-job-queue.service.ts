import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { withRetry } from '../resilience/retry.js';
import {
  type EnqueueOptions,
  type JobHandler,
  type JobPayload,
  type JobQueue,
  isWorkerEnabled,
  SYSTEM_HEARTBEAT_QUEUE,
} from './job-queue.interface.js';

@Injectable()
export class PgBossJobQueue implements JobQueue, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PgBossJobQueue.name);
  private boss: PgBoss | null = null;

  async onModuleInit(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || !process.env['DATABASE_URL']) {
      return;
    }
    await this.start();
    await this.work(SYSTEM_HEARTBEAT_QUEUE, async (payload) => {
      this.logger.log(JSON.stringify({ event: 'job.heartbeat', tenantId: payload.tenantId }));
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async start(): Promise<void> {
    const connectionString = process.env['DATABASE_URL'];
    if (!connectionString || this.boss) {
      return;
    }
    // Pool acotado: Neon limita conexiones y suspende por inactividad (WS7/O7).
    const boss = new PgBoss({
      connectionString,
      schema: 'pgboss',
      max: Number(process.env['PGBOSS_POOL_MAX'] ?? 5),
      application_name: 'mouvai-api-pgboss',
    });
    boss.on('error', (error) => {
      this.logger.error(JSON.stringify({ event: 'pgboss.error', message: error.message }));
    });
    // El arranque en frío puede coincidir con el despertar de Neon: reintenta antes de abortar.
    await withRetry(() => boss.start(), {
      attempts: Number(process.env['DB_CONNECT_ATTEMPTS'] ?? 5),
      baseDelayMs: 1_000,
      onRetry: (attempt) => this.logger.warn(JSON.stringify({ event: 'pgboss.start_retry', attempt })),
    });
    this.boss = boss;
  }

  isRunning(): boolean {
    return this.boss !== null;
  }

  async stop(): Promise<void> {
    if (this.boss) {
      await this.boss.stop();
      this.boss = null;
    }
  }

  async enqueue<T extends JobPayload>(queueName: string, payload: T, options?: EnqueueOptions): Promise<string | null> {
    if (!this.boss) {
      // WS7/O4: nunca descartar en silencio. En pruebas (sin cola real) no hay ruido.
      if (process.env['NODE_ENV'] !== 'test') {
        this.logger.error(JSON.stringify({ event: 'queue.enqueue_dropped', queue: queueName, reason: 'boss_not_started' }));
      }
      return null;
    }
    if (options?.deadLetter) await this.boss.createQueue(options.deadLetter);
    await this.boss.createQueue(queueName);
    const sendOptions: PgBoss.SendOptions = {
      ...(options?.startAfter && options.startAfter > 0 ? { startAfter: options.startAfter } : {}),
      ...(options?.retryLimit !== undefined ? { retryLimit: options.retryLimit } : {}),
      ...(options?.retryDelay !== undefined ? { retryDelay: options.retryDelay } : {}),
      ...(options?.retryBackoff !== undefined ? { retryBackoff: options.retryBackoff } : {}),
      ...(options?.deadLetter ? { deadLetter: options.deadLetter } : {}),
      ...(options?.singletonKey ? { singletonKey: options.singletonKey } : {}),
      ...(options?.expireInSeconds !== undefined ? { expireInSeconds: options.expireInSeconds } : {}),
    };
    return this.boss.send(queueName, payload, sendOptions);
  }

  async schedule(queueName: string, cron: string, payload: JobPayload = {}): Promise<void> {
    if (!this.boss) {
      return;
    }
    if (!isWorkerEnabled()) {
      this.logger.log(JSON.stringify({ event: 'queue.schedule_skipped', queue: queueName, reason: 'worker_disabled' }));
      return;
    }
    await this.boss.createQueue(queueName);
    await this.boss.schedule(queueName, cron, payload, { tz: 'UTC', singletonKey: `cron:${queueName}` });
  }

  async work<T extends JobPayload>(queueName: string, handler: JobHandler<T>): Promise<void> {
    if (!this.boss) {
      return;
    }
    if (!isWorkerEnabled()) {
      this.logger.log(JSON.stringify({ event: 'queue.work_skipped', queue: queueName, reason: 'worker_disabled' }));
      return;
    }
    await this.boss.createQueue(queueName);
    await this.boss.work(queueName, { includeMetadata: true }, async (jobs) => {
      for (const job of jobs) {
        await handler(job.data as T, { retryCount: job.retryCount, retryLimit: job.retryLimit });
      }
    });
  }
}
