import { Module } from '@nestjs/common';
import { VisitsModule } from '../visits/visits.module.js';
import { AccessController } from './access.controller.js';
import { AccessService } from './access.service.js';
import { GatewayWatchdogScheduler } from './gateway-watchdog.scheduler.js';

@Module({
  imports: [VisitsModule],
  controllers: [AccessController],
  providers: [AccessService, GatewayWatchdogScheduler],
  exports: [AccessService],
})
export class AccessModule {}
