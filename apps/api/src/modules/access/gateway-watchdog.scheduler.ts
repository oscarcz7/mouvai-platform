import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import {
  ACCESS_GATEWAY_WATCHDOG_QUEUE,
  JOB_QUEUE_TOKEN,
  type JobQueue,
} from '../../common/queue/job-queue.interface.js';
import { AccessService } from './access.service.js';

/** Cada 2 minutos: vence órdenes caducadas y alerta si un gateway lleva N minutos sin heartbeat. */
@Injectable()
export class GatewayWatchdogScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(GatewayWatchdogScheduler.name);

  constructor(
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(ACCESS_GATEWAY_WATCHDOG_QUEUE, async () => {
        const res = await this.access.runGatewayWatchdogAllTenants();
        if (res.alerts > 0 || res.expired > 0) {
          this.logger.log(JSON.stringify({ event: 'gateway.watchdog', ...res }));
        }
      });
      await this.queue.schedule(ACCESS_GATEWAY_WATCHDOG_QUEUE, '*/2 * * * *');
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: 'scheduler.init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }
}
