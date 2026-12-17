import { Inject, Injectable, Logger } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { extractInboundMessages, type InboundWhatsAppMessage } from './whatsapp-payload.js';

export const WA_INBOUND_QUEUE = 'wa-inbound';

export interface InboundResult {
  received: number;
  stored: number;
  unknownNumber: number;
}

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
    const result: InboundResult = { received: messages.length, stored: 0, unknownNumber: 0 };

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
        await this.queue.enqueue(
          WA_INBOUND_QUEUE,
          { tenantId: tenant.id, waMessageId: row.wa_message_id },
          debounceSec > 0 ? { startAfter: debounceSec } : undefined,
        );
      }
    }

    this.logger.log(JSON.stringify({ event: 'wa.inbound', ...result }));
    return result;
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
