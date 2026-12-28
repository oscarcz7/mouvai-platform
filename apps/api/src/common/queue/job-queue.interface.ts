export interface JobPayload {
  readonly tenantId?: string;
  readonly [key: string]: unknown;
}

/** Delivery metadata of the current attempt (pg-boss: retryCount starts at 0). */
export interface JobMeta {
  readonly retryCount: number;
  readonly retryLimit: number;
}

export type JobHandler<T extends JobPayload = JobPayload> = (payload: T, meta?: JobMeta) => Promise<void>;

export interface EnqueueOptions {
  /** Delay job execution by this many seconds (used for WhatsApp burst debouncing). */
  startAfter?: number;
  /** WS5/W1: explicit retries with exponential backoff; when exhausted the job goes to `deadLetter`. */
  retryLimit?: number;
  /** Base delay between retries, in seconds. */
  retryDelay?: number;
  retryBackoff?: boolean;
  /** Dead-letter queue name used once retries are exhausted. */
  deadLetter?: string;
  /** WS7/O4: evita duplicados (un solo job activo/en cola por clave) en reintentos de webhook o crons. */
  singletonKey?: string;
  /** Max seconds an attempt may run before it is considered failed. */
  expireInSeconds?: number;
}

export interface JobQueue {
  start(): Promise<void>;
  stop(): Promise<void>;
  enqueue<T extends JobPayload>(queueName: string, payload: T, options?: EnqueueOptions): Promise<string | null>;
  work<T extends JobPayload>(queueName: string, handler: JobHandler<T>): Promise<void>;
  /** Registers a cluster-wide cron schedule (only one instance runs each tick). */
  schedule(queueName: string, cron: string, payload?: JobPayload): Promise<void>;
  /** WS7/O8: true si la cola está iniciada (la usa `/ready`). Opcional: implementaciones de prueba lo omiten. */
  isRunning?(): boolean;
}

/**
 * WS7/O4: separa el worker (colas y crons) del proceso web. `WORKER_ENABLED=false` deja la instancia
 * solo encolando; por defecto (sin variable) el proceso hace ambas cosas.
 */
export function isWorkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env['WORKER_ENABLED'] ?? 'true').toLowerCase() !== 'false';
}

export const JOB_QUEUE_TOKEN = Symbol('JOB_QUEUE_TOKEN');

export const SYSTEM_HEARTBEAT_QUEUE = 'system.heartbeat';
export const RESERVATIONS_EXPIRE_QUEUE = 'reservations.expire-holds';
/** Vence órdenes de gateway caducadas y alerta si el gateway deja de enviar heartbeat. */
export const ACCESS_GATEWAY_WATCHDOG_QUEUE = 'access.gateway-watchdog';
export const BILLING_REVIEW_SLA_QUEUE = 'billing.review-sla';
export const BILLING_MONTHLY_FEES_QUEUE = 'billing.monthly-fees';
/** WS4/V1: alerts visits that are still inside long after check-in ("salida vencida"). */
export const VISITS_OVERDUE_EXIT_QUEUE = 'visits.overdue-exit';
/** WS4/V9: anonymises closed visits past the retention window. */
export const VISITS_RETENTION_QUEUE = 'visits.retention';
/** Notifies a resident (WhatsApp) that a payment proof was approved or rejected. */
export const BILLING_NOTIFY_QUEUE = 'billing.notify-resident';

/**
 * Deterministic in-memory JobQueue implementation for unit tests.
 */
export class InMemoryJobQueue implements JobQueue {
  private readonly handlers = new Map<string, JobHandler>();
  public readonly enqueued: Array<{ queueName: string; payload: JobPayload; options?: EnqueueOptions }> = [];

  async start(): Promise<void> {
    return;
  }

  async stop(): Promise<void> {
    return;
  }

  async enqueue<T extends JobPayload>(queueName: string, payload: T, options?: EnqueueOptions): Promise<string | null> {
    this.enqueued.push({ queueName, payload, ...(options ? { options } : {}) });
    const handler = this.handlers.get(queueName);
    if (handler) {
      await handler(payload);
    }
    return `mem-${this.enqueued.length}`;
  }

  async work<T extends JobPayload>(queueName: string, handler: JobHandler<T>): Promise<void> {
    this.handlers.set(queueName, handler as JobHandler);
  }

  public readonly schedules: Array<{ queueName: string; cron: string }> = [];
  async schedule(queueName: string, cron: string): Promise<void> {
    this.schedules.push({ queueName, cron });
  }
}
