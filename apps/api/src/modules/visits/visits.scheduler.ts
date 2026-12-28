import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import {
  JOB_QUEUE_TOKEN,
  VISITS_OVERDUE_EXIT_QUEUE,
  VISITS_RETENTION_QUEUE,
  type JobQueue,
} from '../../common/queue/job-queue.interface.js';
import { VisitsService } from './visits.service.js';

/**
 * WS4: every 30 minutes alerts visits that are still inside after `staleExitHours` (V1); daily
 * anonymises closed visits past the retention window (V9). Both are idempotent.
 */
@Injectable()
export class VisitsScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(VisitsScheduler.name);

  constructor(
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(VisitsService) private readonly visits: VisitsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(VISITS_OVERDUE_EXIT_QUEUE, async () => {
        const res = await this.visits.sweepOverdueExits();
        if (res.alerts > 0) this.logger.log(JSON.stringify({ event: 'visits.overdue_exit_swept', ...res }));
      });
      await this.queue.schedule(VISITS_OVERDUE_EXIT_QUEUE, '*/30 * * * *');
      await this.queue.work(VISITS_RETENTION_QUEUE, async () => {
        const res = await this.visits.anonymizeOldVisits();
        if (res.anonymized > 0) this.logger.log(JSON.stringify({ event: 'visits.anonymized', ...res }));
      });
      // 08:00 UTC = 03:00 Guayaquil.
      await this.queue.schedule(VISITS_RETENTION_QUEUE, '0 8 * * *');
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: 'scheduler.init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }
}
