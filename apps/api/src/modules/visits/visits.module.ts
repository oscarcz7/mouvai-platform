import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { VisitsController } from './visits.controller.js';
import { VisitsScheduler } from './visits.scheduler.js';
import { VisitsService } from './visits.service.js';

@Module({
  imports: [AuthModule],
  controllers: [VisitsController],
  providers: [VisitsService, VisitsScheduler],
  exports: [VisitsService],
})
export class VisitsModule {}
