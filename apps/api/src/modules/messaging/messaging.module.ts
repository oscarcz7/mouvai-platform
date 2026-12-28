import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { IncidentsModule } from '../incidents/incidents.module.js';
import { ReservationsModule } from '../reservations/reservations.module.js';
import { VisitsModule } from '../visits/visits.module.js';
import { createConversationAgent } from './claude-conversation-agent.js';
import { CONVERSATION_AGENT } from './conversation-agent.js';
import { ConversationContextService } from './conversation-context.service.js';
import { ConversationStateService } from './conversation-state.service.js';
import { HandoffsController } from './handoffs.controller.js';
import { InboundReplyService } from './inbound-reply.service.js';
import { InboundService } from './inbound.service.js';
import { ManualSearchService } from './manual-search.service.js';
import { MessagingController } from './messaging.controller.js';
import { PaymentProofNotifier } from './payment-proof-notifier.service.js';
import { createPaymentProofExtractor, PAYMENT_PROOF_EXTRACTOR } from './payment-proof-extractor.js';
import { PendingBookingStore } from './reservation-tools.js';
import { WaPolicyService } from './wa-policy.service.js';
import { WHATSAPP_SENDER, WhatsAppClient } from './whatsapp-client.js';

@Module({
  imports: [AccessModule, ReservationsModule, BillingModule, VisitsModule, IncidentsModule],
  controllers: [MessagingController, HandoffsController],
  providers: [
    InboundService,
    InboundReplyService,
    PaymentProofNotifier,
    PendingBookingStore,
    ConversationContextService,
    ConversationStateService,
    ManualSearchService,
    WaPolicyService,
    { provide: PAYMENT_PROOF_EXTRACTOR, useFactory: () => createPaymentProofExtractor(process.env) },
    { provide: CONVERSATION_AGENT, useFactory: () => createConversationAgent(process.env) },
    { provide: WHATSAPP_SENDER, useFactory: () => new WhatsAppClient(process.env['WA_ACCESS_TOKEN']) },
  ],
  exports: [InboundService, InboundReplyService, ManualSearchService, WaPolicyService],
})
export class MessagingModule {}
