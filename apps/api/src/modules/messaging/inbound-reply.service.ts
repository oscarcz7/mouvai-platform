import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { getLocalDateParts, zonedLocalToUtc } from '@mouvai/rules';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobMeta, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { AccessService } from '../access/access.service.js';
import { BillingService } from '../billing/billing.service.js';
import { IncidentsService } from '../incidents/incidents.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { VisitsService } from '../visits/visits.service.js';
import type { AgentTurnMetrics } from './ai-usage.js';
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
import { WaPolicyService } from './wa-policy.service.js';
import { notifyStaffOfHandoff } from './handoff-notify.js';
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
const RATE_LIMIT_REPLY =
  'Estás enviando muchos mensajes seguidos. Dame un minuto para responderte y escríbeme de nuevo con calma, por favor.';
const DAILY_CAP_REPLY =
  'Llegaste al límite diario de consultas con el asistente. Si es urgente, escribe "hablar con administración" y una persona te atenderá.';
const EXHAUSTED_REPLY =
  'Tuvimos un problema para procesar tu mensaje. Ya avisamos a administración y una persona te responderá por este mismo chat.';
/** A claim older than this is considered abandoned (worker crashed) and may be taken over. */
const CLAIM_STALE_MINUTES = 4;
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
    @Optional() @Inject(WaPolicyService) private readonly policy?: WaPolicyService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(WA_INBOUND_QUEUE, async (payload, meta) => this.handleWithRetryPolicy(payload as InboundReplyJob, meta));
    } catch (err) {
      // Never block API startup because of the worker.
      this.logger.error(
        JSON.stringify({ event: 'wa.worker_init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /**
   * W1: a failure is rethrown so pg-boss retries with backoff. On the last attempt the resident gets an
   * apology, the chat is handed to staff, and the error is rethrown so the job lands in the dead-letter queue.
   */
  async handleWithRetryPolicy(job: InboundReplyJob, meta?: JobMeta): Promise<void> {
    try {
      await this.handle(job);
    } catch (err) {
      this.logger.error(
        JSON.stringify({
          event: 'wa.reply_failed',
          tenantId: job.tenantId,
          attempt: meta ? meta.retryCount + 1 : null,
          error: err instanceof Error ? err.name : 'unknown',
        }),
      );
      if (meta && meta.retryCount >= meta.retryLimit) await this.handleExhausted(job, err);
      throw err;
    }
  }

  /** Apology + human escalation once retries are exhausted. Best effort: never throws. */
  async handleExhausted(job: InboundReplyJob, err: unknown): Promise<void> {
    const ctx: TenantContext = { tenantId: job.tenantId, actorType: 'SYSTEM', actorId: 'wa-retry', channel: 'WHATSAPP' };
    try {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: job.tenantId },
        select: { whatsappPhoneNumberId: true },
      });
      const rows = await this.prisma.withTenant(ctx, (tx) =>
        tx.$queryRaw<Array<{ from_wa_id: string; processed_at: Date | null }>>`
          SELECT from_wa_id, processed_at FROM wa_messages
          WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`,
      );
      const inbound = rows[0];
      if (!inbound || inbound.processed_at || !tenant?.whatsappPhoneNumberId) return;

      let outboundId: string | null = null;
      try {
        outboundId = await this.sender.sendText({
          phoneNumberId: tenant.whatsappPhoneNumberId,
          to: inbound.from_wa_id,
          body: EXHAUSTED_REPLY,
        });
      } catch (sendErr) {
        this.logger.warn(
          JSON.stringify({ event: 'wa.apology_failed', error: sendErr instanceof Error ? sendErr.name : 'unknown' }),
        );
      }
      const minutes = (await this.policy?.getLimits(job.tenantId))?.handoffMinutes ?? 120;
      await this.state?.setHandoff(job.tenantId, inbound.from_wa_id, minutes * 60_000);
      await this.prisma.withTenant(ctx, async (tx) => {
        if (outboundId) {
          await tx.$executeRaw`INSERT INTO wa_messages
              (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp, processed_at)
            VALUES (${generateUuidV7()}::uuid, ${job.tenantId}::uuid, ${outboundId}, 'OUTBOUND',
              ${inbound.from_wa_id}, 'notice', ${EXHAUSTED_REPLY}, now(), now())
            ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
        }
        await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
          WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
        await tx.auditLog.create({
          data: {
            id: generateUuidV7(),
            tenantId: job.tenantId,
            actorType: 'SYSTEM',
            actorId: 'wa-retry',
            action: 'WA_REPLY_EXHAUSTED',
            entity: 'WaMessage',
            entityId: generateUuidV7(),
            channel: 'WHATSAPP',
            after: { waIdSuffix: inbound.from_wa_id.slice(-4), error: err instanceof Error ? err.name : 'unknown', apologySent: Boolean(outboundId) },
          },
        });
      });
      await notifyStaffOfHandoff(this.incidents, ctx, 'No se pudo responder automáticamente al residente tras varios intentos.');
    } catch (escErr) {
      this.logger.error(
        JSON.stringify({ event: 'wa.escalation_failed', error: escErr instanceof Error ? escErr.name : 'unknown' }),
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

    // W2: take the "processing" claim before anything is sent to Meta. A concurrent or duplicated job
    // finds the claim and stays out; a crashed worker's claim goes stale and a retry takes over.
    if (!(await this.claim(ctx, [job.waMessageId]))) {
      this.logger.log(JSON.stringify({ event: 'wa.skipped_claimed', tenantId: job.tenantId }));
      return;
    }
    try {
      await this.process(job, ctx, tenant, inbound);
    } catch (err) {
      await this.release(ctx, [job.waMessageId]).catch(() => undefined);
      throw err;
    }
  }

  /** Atomically marks messages as being processed. Returns the ids actually claimed. */
  private async claimRows(ctx: TenantContext, ids: string[]): Promise<string[]> {
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.$queryRaw<Array<{ wa_message_id?: string }>>`UPDATE wa_messages SET processing_at = now()
        WHERE wa_message_id IN (${Prisma.join(ids)}) AND direction = 'INBOUND' AND processed_at IS NULL
          AND (processing_at IS NULL OR processing_at < now() - make_interval(mins => ${CLAIM_STALE_MINUTES}))
        RETURNING wa_message_id`,
    );
    return Array.isArray(rows) ? rows.map((r) => r.wa_message_id ?? ids[0]!) : [];
  }

  private async claim(ctx: TenantContext, ids: string[]): Promise<boolean> {
    return (await this.claimRows(ctx, ids)).length > 0;
  }

  private async release(ctx: TenantContext, ids: string[]): Promise<void> {
    await this.prisma.withTenant(ctx, (tx) =>
      tx.$queryRaw`UPDATE wa_messages SET processing_at = NULL
        WHERE wa_message_id IN (${Prisma.join(ids)}) AND direction = 'INBOUND' AND processed_at IS NULL
        RETURNING wa_message_id`,
    );
  }

  private async process(
    job: InboundReplyJob,
    ctx: TenantContext,
    tenant: { whatsappPhoneNumberId: string | null; timezone: string | null },
    inbound: {
      from_wa_id: string;
      message_type: string;
      body_text: string | null;
      media_id: string | null;
      media_mime: string | null;
      interactive_id?: string | null;
    },
  ): Promise<void> {
    // Coalesce rapid multi-bubble text bursts from the same resident into 1 LLM call and 1 Meta reply.
    let processedIds = [job.waMessageId];
    let combinedText = inbound.body_text;
    if (inbound.message_type === 'text' && inbound.body_text) {
      const burst = await this.loadPendingTextBurst(ctx, inbound.from_wa_id);
      if (burst.length > 1) {
        // Other bubbles of the burst may already be claimed by another worker: only take the free ones.
        const extra = burst.map((m) => m.wa_message_id).filter((id) => id !== job.waMessageId);
        const claimedExtra = new Set(await this.claimRows(ctx, extra));
        const usable = burst.filter((m) => m.wa_message_id === job.waMessageId || claimedExtra.has(m.wa_message_id));
        processedIds = usable.map((m) => m.wa_message_id);
        combinedText = usable.map((m) => m.body_text).join('\n');
        if (processedIds.length === 0) processedIds = [job.waMessageId];
      }
    }

    const phoneNumberId = tenant.whatsappPhoneNumberId!;
    try {
      await this.sendReply(job, ctx, tenant, inbound, combinedText, processedIds, phoneNumberId);
    } catch (err) {
      if (processedIds.length > 1) await this.release(ctx, processedIds).catch(() => undefined);
      throw err;
    }
  }

  private async sendReply(
    job: InboundReplyJob,
    ctx: TenantContext,
    tenant: { timezone: string | null },
    inbound: {
      from_wa_id: string;
      message_type: string;
      body_text: string | null;
      media_id: string | null;
      media_mime: string | null;
      interactive_id?: string | null;
    },
    combinedText: string | null,
    processedIds: string[],
    phoneNumberId: string,
  ): Promise<void> {
    const timezone = tenant.timezone || 'America/Guayaquil';

    // W4: per-sender throttle. Over the limit: one fixed notice per minute, no model call, nothing else runs.
    if (this.policy) {
      const limits = await this.policy.getLimits(job.tenantId);
      if (await this.policy.isRateLimited(job.tenantId, inbound.from_wa_id, limits.ratePerMinute)) {
        const alreadyWarned = await this.policy.noticeRecentlySent(job.tenantId, inbound.from_wa_id);
        let noticeId: string | null = null;
        if (!alreadyWarned) {
          noticeId = await this.sender.sendText({ phoneNumberId, to: inbound.from_wa_id, body: RATE_LIMIT_REPLY });
        }
        await this.recordOutbound(ctx, job.tenantId, inbound.from_wa_id, noticeId, 'notice', RATE_LIMIT_REPLY, processedIds);
        this.logger.warn(JSON.stringify({ event: 'wa.rate_limited', tenantId: job.tenantId, noticeSent: !alreadyWarned }));
        return;
      }
    }
    const resident = await this.findResident(job.tenantId, inbound.from_wa_id, phoneNumberId, timezone);

    const outcome = await this.replyFor(
      job,
      { ...inbound, body_text: combinedText },
      resident,
      processedIds,
      timezone,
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

    // The reply is already with Meta: bookkeeping failures are logged and never rethrown, because a
    // retry would send the same answer twice (W2).
    await this.recordOutbound(ctx, job.tenantId, inbound.from_wa_id, outboundId, outboundType, outboundBody, processedIds);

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

  /** Stores the outbound row and marks the inbound messages processed in one transaction; never throws. */
  private async recordOutbound(
    ctx: TenantContext,
    tenantId: string,
    waId: string,
    outboundId: string | null,
    outboundType: string,
    outboundBody: string,
    processedIds: string[],
  ): Promise<void> {
    try {
      await this.prisma.withTenant(ctx, async (tx) => {
        if (outboundId) {
          await tx.$executeRaw`INSERT INTO wa_messages
              (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp)
            VALUES (${generateUuidV7()}::uuid, ${tenantId}::uuid, ${outboundId}, 'OUTBOUND',
              ${waId}, ${outboundType}, ${outboundBody}, now())
            ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
        }
        if (processedIds.length === 1) {
          await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
            WHERE wa_message_id = ${processedIds[0]!} AND direction = 'INBOUND'`;
        } else {
          await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
            WHERE wa_message_id IN (${Prisma.join(processedIds)}) AND direction = 'INBOUND'`;
        }
      });
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: 'wa.record_failed', tenantId, error: err instanceof Error ? err.name : 'unknown' }),
      );
      // Last resort: at least stop the retry from answering again.
      await this.markProcessed(ctx, processedIds).catch(() => undefined);
    }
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
    } catch (err) {
      // Degrades to answering the single message; never silent.
      this.logger.warn(
        JSON.stringify({ event: 'wa.burst_load_failed', error: err instanceof Error ? err.name : 'unknown' }),
      );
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
    timezone: string = 'America/Guayaquil',
  ): Promise<ReplyOutcome> {
    if (!resident) return { text: NOT_REGISTERED_REPLY };
    if (inbound.message_type === 'image') {
      const text = await handlePaymentProof(
        { prisma: this.prisma, billing: this.billing, extractor: this.extractor, sender: this.sender },
        resident,
        {
          waMessageId: job.waMessageId,
          mediaId: inbound.media_id,
          mediaMime: inbound.media_mime,
          caption: inbound.body_text,
        },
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
        policy: this.policy,
      },
      resident,
      job.waMessageId,
      { text: inbound.body_text, hasPending: await this.hasPendingAction(job.tenantId, inbound.from_wa_id) },
    );

    const direct = await tools.preempt?.(inbound.body_text, inbound.interactive_id ?? null);
    if (direct) {
      return {
        text: direct,
        directOutbound: tools.consumeDirectOutbound?.() ?? null,
      };
    }

    // W4: daily token budget per resident. Deterministic replies above stay free and always available.
    const day = WaPolicyService.dayKey(new Date(), timezone);
    if (this.policy) {
      const limits = await this.policy.getLimits(job.tenantId);
      const used = await this.policy.tokensUsedToday(job.tenantId, inbound.from_wa_id, day);
      if (used >= limits.dailyTokenCap) {
        this.logger.warn(JSON.stringify({ event: 'wa.daily_cap_reached', tenantId: job.tenantId }));
        return { text: DAILY_CAP_REPLY };
      }
    }
    const usage = { inputTokens: 0, outputTokens: 0 };
    let turnMetrics: AgentTurnMetrics | null = null;

    const [history, staticContext] = await Promise.all([
      this.loadHistory(job.tenantId, inbound.from_wa_id, currentMessageIds),
      this.context ? this.context.getStaticContext(job.tenantId) : Promise.resolve(''),
    ]);
    const dynamicContext = this.context ? this.context.buildDynamicContext(resident) : undefined;

    let text: string;
    try {
      text = await this.agent.reply({
        tenantId: job.tenantId,
        fromWaId: inbound.from_wa_id,
        text: inbound.body_text,
        tools,
        history,
        onUsage: (u) => {
          usage.inputTokens += u.inputTokens;
          usage.outputTokens += u.outputTokens;
        },
        onMetrics: (m) => {
          turnMetrics = m;
        },
      ...(resident.timezone ? { timezone: resident.timezone } : {}),
      ...(staticContext ? { staticContext } : {}),
      ...(dynamicContext ? { dynamicContext } : {}),
      });
    } finally {
      const metrics = turnMetrics as AgentTurnMetrics | null;
      if (this.policy && metrics && metrics.llmCalls > 0) {
        await this.policy.recordAiMetrics(job.tenantId, day, metrics).catch((err: unknown) =>
          this.logger.error(
            JSON.stringify({ event: 'wa.metrics_record_failed', error: err instanceof Error ? err.name : 'unknown' }),
          ),
        );
      }
      // Tokens are spent even when a later tool round fails, so they count against the budget.
      if (this.policy && usage.inputTokens + usage.outputTokens > 0) {
        await this.policy.recordUsage(job.tenantId, inbound.from_wa_id, day, usage).catch((err: unknown) =>
          this.logger.error(
            JSON.stringify({ event: 'wa.usage_record_failed', error: err instanceof Error ? err.name : 'unknown' }),
          ),
        );
      }
    }

    return {
      text,
      directOutbound: tools.consumeDirectOutbound?.() ?? null,
      buttons: tools.consumeReplyButtons?.() ?? null,
    };
  }

  /** WS6/A3: fail-open (true) so a state read error never hides the confirmation tools. */
  private async hasPendingAction(tenantId: string, waId: string): Promise<boolean> {
    if (!this.state) return false;
    try {
      return (await this.state.getPending(tenantId, waId, new Date())) != null;
    } catch {
      return true;
    }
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
