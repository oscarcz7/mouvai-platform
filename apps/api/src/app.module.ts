import { Module } from '@nestjs/common';
import { PrismaModule } from './common/prisma/prisma.module.js';
import { QueueModule } from './common/queue/queue.module.js';
import { AccessModule } from './modules/access/access.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { CadastreModule } from './modules/cadastre/cadastre.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { DocumentsModule } from './modules/documents/documents.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { IncidentsModule } from './modules/incidents/incidents.module.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { OnboardingModule } from './modules/onboarding/onboarding.module.js';
import { ReservationsModule } from './modules/reservations/reservations.module.js';
import { TenantsModule } from './modules/tenants/tenants.module.js';
import { VisitsModule } from './modules/visits/visits.module.js';

@Module({
  imports: [
    PrismaModule,
    QueueModule,
    AuthModule,
    TenantsModule,
    CatalogModule,
    DocumentsModule,
    OnboardingModule,
    CadastreModule,
    ReservationsModule,
    AccessModule,
    BillingModule,
    VisitsModule,
    IncidentsModule,
    AuditModule,
    MessagingModule,
    HealthModule,
  ],
})
export class AppModule {}
