import { Inject, Injectable, Logger } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import {
  extractInboundMessages,
  extractMessageStatuses,
  type InboundWhatsAppMessage,
  type WhatsAppMessageStatus,
} from './whatsapp-payload.js';

export const WA_INBOUND_QUEUE = 'wa-inbound';

export interface InboundResult {
  received: number;
  stored: number;
  unknownNumber: number;
  /** W10: delivery statuses applied to outbound messages. */
  statuses: number;
}

/** Retry policy for the reply worker (W1): 3 retries, 10s base with exponential backoff, then dead-letter. */
export const WA_INBOUND_DEAD_QUEUE = 'wa-inbound.dead';
export const WA_INBOUND_RETRY = {
  retryLimit: 3,
  retryDelay: 10,
  retryBackoff: true,
  deadLetter: WA_INBOUND_DEAD_QUEUE,
  expireInSeconds: 300,
} as const;

const STATUS_RANK: Record<WhatsAppMessageStatus['status'], number> = { sent: 1, delivered: 2, read: 3, failed: 4 };

@Injectable()
export class InboundService {
  private readonly logger = new Logger(InboundService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
  ) {}

  /**
   * Stores every new inbound message once (idempotent on Meta's message id) and enqueues it
   * for the agent worker. Messages for an unknown phone number are dropped and counted.
   * Logs never include message text or phone numbers.
   */
  async handlePayload(payload: unknown, now: Date = new Date()): Promise<InboundResult> {
    const messages = extractInboundMessages(payload);
    const result: InboundResult = { received: messages.length, stored: 0, unknownNumber: 0, statuses: 0 };

    const byNumber = new Map<string, InboundWhatsAppMessage[]>();
    for (const m of messages) {
      const list = byNumber.get(m.phoneNumberId) ?? [];
      list.push(m);
      byNumber.set(m.phoneNumberId, list);
    }

    for (const [phoneNumberId, list] of byNumber) {
      // Tenants are not under RLS, so the lookup works before a tenant context exists.
      const tenant = await this.prisma.tenant.findUnique({
        where: { whatsappPhoneNumberId: phoneNumberId },
        select: { id: true },
      });
      if (!tenant) {
        result.unknownNumber += list.length;
        this.logger.warn(JSON.stringify({ event: 'wa.unknown_phone_number', messages: list.length }));
        continue;
      }
      const ctx: TenantContext = { tenantId: tenant.id, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
      // Only the rows this INSERT actually created are enqueued. ON CONFLICT makes concurrent
      // deliveries of the same message safe: exactly one of them gets the row back.
      const created = await this.prisma.withTenant(ctx, async (tx) => {
        const values = list.map((m) => Prisma.sql`(
          ${generateUuidV7(now.getTime())}::uuid, ${tenant.id}::uuid, ${m.waMessageId}, ${m.fromWaId},
          ${m.messageType}, ${m.bodyText}, ${m.messageTimestamp}, ${m.mediaId}, ${m.mediaMime}, ${m.interactiveId ?? null}
        )`);
        return tx.$queryRaw<Array<{ wa_message_id: string }>>`
          INSERT INTO wa_messages (id, tenant_id, wa_message_id, from_wa_id, message_type, body_text, message_timestamp, media_id, media_mime, interactive_id)
          VALUES ${Prisma.join(values)}
          ON CONFLICT (tenant_id, wa_message_id) DO NOTHING
          RETURNING wa_message_id`;
      });
      result.stored += created.length;
      const debounceSec = this.debounceSeconds();
      for (const row of created) {
        // WS7/O4: el mensaje ya está guardado; si encolar falla (arranque en frío, BD despertando) el
        // webhook igual responde 200 rápido para que Meta no reintente, y queda traza sin PII.
        try {
          await this.queue.enqueue(
            WA_INBOUND_QUEUE,
            { tenantId: tenant.id, waMessageId: row.wa_message_id },
            {
              ...(debounceSec > 0 ? { startAfter: debounceSec } : {}),
              ...WA_INBOUND_RETRY,
              singletonKey: `wa-inbound:${tenant.id}:${row.wa_message_id}`,
            },
          );
        } catch (err) {
          this.logger.error(
            JSON.stringify({ event: 'wa.enqueue_failed', tenantId: tenant.id, error: err instanceof Error ? err.name : 'unknown' }),
          );
        }
      }
    }

    result.statuses = await this.applyStatuses(extractMessageStatuses(payload));

    this.logger.log(JSON.stringify({ event: 'wa.inbound', ...result }));
    return result;
  }

  /**
   * W10: records Meta delivery statuses on our outbound rows. Statuses arrive out of order, so a row
   * only moves forward (sent < delivered < read); `failed` always wins and keeps Meta's error code.
   */
  private async applyStatuses(statuses: WhatsAppMessageStatus[]): Promise<number> {
    let applied = 0;
    for (const st of statuses) {
      const tenant = await this.prisma.tenant.findUnique({
        where: { whatsappPhoneNumberId: st.phoneNumberId },
        select: { id: true },
      });
      if (!tenant) continue;
      const ctx: TenantContext = { tenantId: tenant.id, actorType: 'SYSTEM', actorId: 'whatsapp-status', channel: 'WHATSAPP' };
      const rank = STATUS_RANK[st.status];
      const changed = await this.prisma.withTenant(ctx, async (tx) => {
        const count = await tx.$executeRaw`UPDATE wa_messages
          SET delivery_status = ${st.status}, delivery_status_at = ${st.statusAt},
              delivery_error_code = ${st.errorCode}, delivery_error = ${st.errorMessage}
          WHERE wa_message_id = ${st.waMessageId} AND direction = 'OUTBOUND'
            AND (delivery_status IS NULL
              OR CASE delivery_status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 4 END < ${rank})`;
        if (count > 0 && st.status === 'failed') {
          await tx.auditLog.create({
            data: {
              id: generateUuidV7(),
              tenantId: tenant.id,
              actorType: 'SYSTEM',
              actorId: 'whatsapp-status',
              action: 'WA_DELIVERY_FAILED',
              entity: 'WaMessage',
              entityId: generateUuidV7(),
              channel: 'WHATSAPP',
              after: { waMessageId: st.waMessageId, errorCode: st.errorCode },
            },
          });
        }
        return count;
      });
      if (changed > 0) applied += 1;
      if (changed > 0 && st.status === 'failed') {
        this.logger.warn(JSON.stringify({ event: 'wa.delivery_failed', tenantId: tenant.id, errorCode: st.errorCode }));
      }
    }
    return applied;
  }

  /**
   * Short delay before processing inbound WhatsApp messages so rapid multi-bubble bursts
   * ("Hola" + "quiero el gym" + "mañana a las 6") are coalesced into 1 LLM call and 1 Meta reply.
   */
  private debounceSeconds(): number {
    if (process.env['NODE_ENV'] === 'test') return 0;
    const raw = process.env['WA_DEBOUNCE_SECONDS'];
    if (raw === undefined || raw === '') return 3;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3;
  }
}
