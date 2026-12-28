import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import {
  BILLING_MONTHLY_FEES_QUEUE,
  BILLING_REVIEW_SLA_QUEUE,
  JOB_QUEUE_TOKEN,
  type JobQueue,
} from '../../common/queue/job-queue.interface.js';
import { BillingService } from './billing.service.js';

/**
 * WS2: hourly SLA sweep of payment proofs in review (F9) and a daily, idempotent monthly-fee run for
 * buildings that opted in with `autoGenerateMonthlyFees` (F12). Already-billed units are skipped, so
 * running every day also catches up after downtime.
 */
@Injectable()
export class BillingScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(BillingScheduler.name);

  constructor(
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(BILLING_REVIEW_SLA_QUEUE, async () => {
        const res = await this.billing.sweepPaymentReviewSla();
        if (res.alerts > 0 || res.expired > 0) {
          this.logger.log(JSON.stringify({ event: 'billing.review_sla_swept', ...res }));
        }
      });
      await this.queue.schedule(BILLING_REVIEW_SLA_QUEUE, '15 * * * *');
      await this.queue.work(BILLING_MONTHLY_FEES_QUEUE, async () => {
        const created = await this.billing.generateMonthlyFeesAllTenants();
        if (created > 0) this.logger.log(JSON.stringify({ event: 'billing.monthly_fees_generated', created }));
      });
      // 07:00 UTC = 02:00 Guayaquil.
      await this.queue.schedule(BILLING_MONTHLY_FEES_QUEUE, '0 7 * * *');
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: 'scheduler.init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }
}
