import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { getLocalDateParts, zonedLocalToUtc } from '@mouvai/rules';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { AccessService } from '../access/access.service.js';
import { BillingService } from '../billing/billing.service.js';
import { IncidentsService } from '../incidents/incidents.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { VisitsService } from '../visits/visits.service.js';
import { createBuildingTools } from './building-tools.js';
import {
  CONVERSATION_AGENT,
  type ConversationAgent,
  type ConversationHistoryItem,
  type DirectOutboundMessage,
  type InteractiveButtonOption,
} from './conversation-agent.js';
import { ConversationContextService, type ResidentContextInfo } from './conversation-context.service.js';
import { ConversationStateService } from './conversation-state.service.js';
import { WA_INBOUND_QUEUE } from './inbound.service.js';
import { ManualSearchService } from './manual-search.service.js';
import { PAYMENT_PROOF_EXTRACTOR, type PaymentProofExtractor } from './payment-proof-extractor.js';
import { handlePaymentProof } from './payment-proof-flow.js';
import { PendingBookingStore, type Resident } from './reservation-tools.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp-client.js';

export interface InboundReplyJob {
  tenantId: string;
  waMessageId: string;
  [key: string]: unknown;
}

interface ResidentProfile extends Resident, ResidentContextInfo {}

interface ReplyOutcome {
  text: string;
  directOutbound?: DirectOutboundMessage | null;
  buttons?: InteractiveButtonOption[] | null;
}

const NON_TEXT_REPLY = 'Por ahora solo puedo leer mensajes de texto o fotos de comprobantes. Escríbeme tu consulta, por favor.';
const NOT_REGISTERED_REPLY =
  'No encontramos tu número registrado en el edificio. Escribe a administración para que te den de alta.';

/**
 * Consumes wa-inbound: coalesces rapid multi-bubble bursts into 1 LLM turn, injects cached building
 * context + resident identity, runs deterministic confirmations (0 tokens) or Claude with tools,
 * and sends a single consolidated WhatsApp reply (text, interactive buttons, or QR image).
 */
@Injectable()
export class InboundReplyService implements OnApplicationBootstrap {
  private readonly logger = new Logger(InboundReplyService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(CONVERSATION_AGENT) private readonly agent: ConversationAgent,
    @Inject(WHATSAPP_SENDER) private readonly sender: WhatsAppSender,
    @Inject(ReservationsService) private readonly reservations: ReservationsService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(PendingBookingStore) private readonly pending: PendingBookingStore,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(PAYMENT_PROOF_EXTRACTOR) private readonly extractor: PaymentProofExtractor,
    @Optional() @Inject(VisitsService) private readonly visits?: VisitsService,
    @Optional() @Inject(IncidentsService) private readonly incidents?: IncidentsService,
    @Optional() @Inject(ConversationContextService) private readonly context?: ConversationContextService,
    @Optional() @Inject(ConversationStateService) private readonly state?: ConversationStateService,
    @Optional() @Inject(ManualSearchService) private readonly manual?: ManualSearchService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(WA_INBOUND_QUEUE, async (payload) => this.handle(payload as InboundReplyJob));
    } catch (err) {
      // Never block API startup because of the worker.
      this.logger.error(
        JSON.stringify({ event: 'wa.worker_init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  async handle(job: InboundReplyJob): Promise<void> {
    const ctx: TenantContext = { tenantId: job.tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: job.tenantId },
      select: { whatsappPhoneNumberId: true, timezone: true },
    });
    const inbound = await this.prisma.withTenant(ctx, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          from_wa_id: string;
          message_type: string;
          body_text: string | null;
          processed_at: Date | null;
          media_id: string | null;
          media_mime: string | null;
          interactive_id?: string | null;
        }>
      >`SELECT from_wa_id, message_type, body_text, processed_at, media_id, media_mime, interactive_id FROM wa_messages
        WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
      return rows[0];
    });

    // Already answered (retry after crash or coalesced into an earlier burst job) or unknown.
    if (!inbound || inbound.processed_at) return;
    if (!tenant?.whatsappPhoneNumberId) throw new Error('tenant sin número de WhatsApp');

    // If a human staff member took over the chat, stay silent and mark processed.
    if (this.state && (await this.state.isHandedOff(job.tenantId, inbound.from_wa_id))) {
      await this.markProcessed(ctx, [job.waMessageId]);
      this.logger.log(JSON.stringify({ event: 'wa.skipped_handoff', tenantId: job.tenantId }));
      return;
    }

    // Coalesce rapid multi-bubble text bursts from the same resident into 1 LLM call and 1 Meta reply.
    let processedIds = [job.waMessageId];
    let combinedText = inbound.body_text;
    if (inbound.message_type === 'text' && inbound.body_text) {
      const burst = await this.loadPendingTextBurst(ctx, inbound.from_wa_id);
      if (burst.length > 1) {
        processedIds = burst.map((m) => m.wa_message_id);
        combinedText = burst.map((m) => m.body_text).join('\n');
      }
    }

    const phoneNumberId = tenant.whatsappPhoneNumberId;
    const timezone = tenant.timezone || 'America/Guayaquil';
    const resident = await this.findResident(job.tenantId, inbound.from_wa_id, phoneNumberId, timezone);

    const outcome = await this.replyFor(
      job,
      { ...inbound, body_text: combinedText },
      resident,
      processedIds,
    );

    let outboundId: string;
    let outboundType = 'text';
    let outboundBody = outcome.text;

    if (outcome.directOutbound) {
      // Tool (e.g. confirm_booking QR image) already sent the consolidated Meta message.
      outboundId = outcome.directOutbound.id;
      outboundType = outcome.directOutbound.messageType;
      outboundBody = outcome.directOutbound.bodyText;
    } else if (outcome.buttons && outcome.buttons.length > 0 && this.sender.sendInteractiveButtons) {
      outboundId = await this.sender.sendInteractiveButtons({
        phoneNumberId,
        to: inbound.from_wa_id,
        body: outcome.text,
        buttons: outcome.buttons,
      });
      outboundType = 'interactive';
    } else {
      outboundId = await this.sender.sendText({ phoneNumberId, to: inbound.from_wa_id, body: outcome.text });
    }

    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`INSERT INTO wa_messages
          (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp)
        VALUES (${generateUuidV7()}::uuid, ${job.tenantId}::uuid, ${outboundId}, 'OUTBOUND',
          ${inbound.from_wa_id}, ${outboundType}, ${outboundBody}, now())
        ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
      if (processedIds.length === 1) {
        await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
          WHERE wa_message_id = ${processedIds[0]!} AND direction = 'INBOUND'`;
      } else {
        await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
          WHERE wa_message_id IN (${Prisma.join(processedIds)}) AND direction = 'INBOUND'`;
      }
    });

    this.logger.log(
      JSON.stringify({
        event: 'wa.reply_sent',
        tenantId: job.tenantId,
        resident: Boolean(resident),
        coalesced: processedIds.length,
        outboundType,
      }),
    );
  }

  /** Monthly outbound count for Meta's 1,000 free customer-service replies quota monitoring. */
  async getMonthlyOutboundCount(tenantId: string): Promise<number> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const tz = tenant?.timezone || 'America/Guayaquil';
    const localNow = getLocalDateParts(new Date(), tz);
    const monthStartUtc = zonedLocalToUtc(`${localNow.monthKey}-01`, '00:00', tz);
    const ctx: TenantContext = { tenantId, actorType: 'SYSTEM', actorId: 'quota-check', channel: 'SYSTEM' };
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(*) AS count FROM wa_messages
        WHERE direction = 'OUTBOUND'
          AND received_at >= ${monthStartUtc}
      `,
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async markProcessed(ctx: TenantContext, ids: string[]): Promise<void> {
    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
        WHERE wa_message_id IN (${Prisma.join(ids)}) AND direction = 'INBOUND'`;
    });
  }

  private async loadPendingTextBurst(
    ctx: TenantContext,
    waId: string,
  ): Promise<Array<{ wa_message_id: string; body_text: string }>> {
    try {
      const rows = await this.prisma.withTenant(ctx, (tx) =>
        tx.$queryRaw<Array<{ wa_message_id: string; body_text: string }>>`
          SELECT wa_message_id, body_text FROM wa_messages
          WHERE from_wa_id = ${waId}
            AND direction = 'INBOUND'
            AND message_type = 'text'
            AND body_text IS NOT NULL
            AND processed_at IS NULL
            AND received_at > now() - interval '2 minutes'
          ORDER BY received_at ASC
          LIMIT 6`,
      );
      return Array.isArray(rows) ? rows.filter((r) => Boolean(r.wa_message_id && r.body_text)) : [];
    } catch {
      return [];
    }
  }

  private async replyFor(
    job: InboundReplyJob,
    inbound: {
      from_wa_id: string;
      message_type: string;
      body_text: string | null;
      media_id: string | null;
      media_mime: string | null;
      interactive_id?: string | null;
    },
    resident: ResidentProfile | null,
    currentMessageIds: string[],
  ): Promise<ReplyOutcome> {
    if (!resident) return { text: NOT_REGISTERED_REPLY };
    if (inbound.message_type === 'image') {
      const text = await handlePaymentProof(
        { prisma: this.prisma, billing: this.billing, extractor: this.extractor, sender: this.sender },
        resident,
        { waMessageId: job.waMessageId, mediaId: inbound.media_id, mediaMime: inbound.media_mime },
      );
      return { text };
    }
    const isTextOrInteractive = inbound.message_type === 'text' || inbound.message_type === 'interactive';
    if (!isTextOrInteractive || !inbound.body_text) return { text: NON_TEXT_REPLY };

    const tools = createBuildingTools(
      {
        prisma: this.prisma,
        reservations: this.reservations,
        access: this.access,
        sender: this.sender,
        pending: this.pending,
        billing: this.billing,
        visits: this.visits,
        incidents: this.incidents,
        manual: this.manual,
        state: this.state,
      },
      resident,
      job.waMessageId,
    );

    const direct = await tools.preempt?.(inbound.body_text, inbound.interactive_id ?? null);
    if (direct) {
      return {
        text: direct,
        directOutbound: tools.consumeDirectOutbound?.() ?? null,
      };
    }

    const [history, staticContext] = await Promise.all([
      this.loadHistory(job.tenantId, inbound.from_wa_id, currentMessageIds),
      this.context ? this.context.getStaticContext(job.tenantId) : Promise.resolve(''),
    ]);
    const dynamicContext = this.context ? this.context.buildDynamicContext(resident) : undefined;

    const text = await this.agent.reply({
      tenantId: job.tenantId,
      fromWaId: inbound.from_wa_id,
      text: inbound.body_text,
      tools,
      history,
      ...(resident.timezone ? { timezone: resident.timezone } : {}),
      ...(staticContext ? { staticContext } : {}),
      ...(dynamicContext ? { dynamicContext } : {}),
    });

    return {
      text,
      directOutbound: tools.consumeDirectOutbound?.() ?? null,
      buttons: tools.consumeReplyButtons?.() ?? null,
    };
  }

  /** Last 8 messages of this conversation (both directions) from the past 60 minutes, oldest first. */
  private async loadHistory(
    tenantId: string,
    waId: string,
    excludeWaMessageIds: string[],
  ): Promise<ConversationHistoryItem[]> {
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.$queryRaw<Array<{ direction: string; body_text: string }>>`
        SELECT direction, body_text FROM wa_messages
        WHERE from_wa_id = ${waId} AND wa_message_id NOT IN (${Prisma.join(excludeWaMessageIds)})
          AND body_text IS NOT NULL AND received_at > now() - interval '60 minutes'
        ORDER BY received_at DESC LIMIT 8`,
    );
    return rows
      .reverse()
      .map((r) => ({ role: r.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const), text: r.body_text }));
  }

  /** Looks the sender up by phone (stored as E.164 with "+") within the building; null if not a resident. */
  private async findResident(
    tenantId: string,
    waId: string,
    phoneNumberId: string,
    timezone: string = 'America/Guayaquil',
  ): Promise<ResidentProfile | null> {
    const now = new Date();
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    const person = await this.prisma.withTenant(ctx, (tx) =>
      tx.person.findFirst({
        where: { tenantId, waPhone: `+${waId}`, isActive: true },
        select: {
          id: true,
          fullName: true,
          occupancies: {
            where: {
              validFrom: { lte: now },
              OR: [{ validTo: null }, { validTo: { gt: now } }],
              unit: { isActive: true },
            },
            orderBy: { validFrom: 'desc' },
            select: {
              unitId: true,
              role: true,
              unit: { select: { number: true, unitType: { select: { name: true } } } },
            },
          },
        },
      }),
    );
    const activeOccupancies = person?.occupancies ?? [];
    // Prefer an active residential occupancy over OWNER_LANDLORD when a person holds multiple units.
    const occupancy =
      activeOccupancies.find((o) => o.role !== 'OWNER_LANDLORD') ?? activeOccupancies[0];
    if (!person || !occupancy) return null;
    return {
      tenantId,
      waId,
      phoneNumberId,
      timezone,
      personId: person.id,
      unitId: occupancy.unitId,
      fullName: person.fullName,
      unitCode: occupancy.unit?.number ?? null,
      unitTypeName: occupancy.unit?.unitType?.name ?? null,
      role: occupancy.role ?? null,
    };
  }
}
