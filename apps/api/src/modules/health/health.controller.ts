import { Controller, Get, Inject, Optional, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { isWorkerEnabled, JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { Public } from '../auth/decorators/roles.decorator.js';

@Controller()
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(JOB_QUEUE_TOKEN) private readonly queue?: JobQueue,
  ) {}

  @Public()
  @Get('health')
  health() {
    return {
      status: 'ok',
      service: 'mouvai-api',
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get('ready')
  async ready() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException({
        status: 'not_ready',
        database: 'unreachable',
      });
    }
    // WS7/O8: con worker habilitado y cola real configurada, una cola caída deja la instancia no lista.
    const queueRequired =
      isWorkerEnabled() && process.env['NODE_ENV'] !== 'test' && Boolean(process.env['DATABASE_URL']);
    const queueState =
      this.queue?.isRunning === undefined ? 'unknown' : this.queue.isRunning() ? 'ok' : 'down';
    if (queueRequired && queueState === 'down') {
      throw new ServiceUnavailableException({ status: 'not_ready', database: 'ok', queue: 'down' });
    }
    return {
      status: 'ready',
      database: 'ok',
      queue: queueState,
      timestamp: new Date().toISOString(),
    };
  }
}
