import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { type TenantContext } from '@mouvai/domain';
import { withRetry } from '../resilience/retry.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit(): Promise<void> {
    if (process.env['DATABASE_URL']) {
      // Neon puede estar suspendido por inactividad: la primera conexión reintenta antes de abortar el arranque.
      await withRetry(() => this.$connect(), {
        attempts: Number(process.env['DB_CONNECT_ATTEMPTS'] ?? 5),
        baseDelayMs: 1_000,
        onRetry: (attempt) => {
          process.stderr.write(`${JSON.stringify({ severity: 'WARNING', event: 'db.connect_retry', attempt })}\n`);
        },
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Executes a callback inside a transaction with PostgreSQL RLS tenant context set.
   */
  async withTenant<T>(
    ctx: TenantContext,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<T> {
    return this.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${ctx.tenantId}, true)`;
        return fn(tx);
      },
      {
        timeout: options?.timeout ?? 30_000,
        maxWait: options?.maxWait ?? 10_000,
      },
    );
  }
}
