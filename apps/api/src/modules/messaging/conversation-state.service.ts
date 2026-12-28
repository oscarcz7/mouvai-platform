import { Inject, Injectable, Logger } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { WhatsAppSender } from './whatsapp-client.js';
import { WhatsAppWindowClosedError, type WaPolicyService } from './wa-policy.service.js';

const DEFAULT_PENDING_TTL_MS = 15 * 60_000;
const DEFAULT_HANDOFF_MS = 2 * 60 * 60_000; // 2 hours pause when staff takes over

export interface PendingActionRecord {
  kind: 'booking' | 'cancel_booking' | 'modify_booking' | 'visit' | 'ticket';
  proposedInTurn: string;
  payload: Record<string, unknown>;
}

/**
 * Persistent per-resident WhatsApp state (pending confirmation actions & human handoff pause).
 * Backed by PostgreSQL (`wa_conversation_states`, RLS-scoped). The in-memory map exists only for
 * unit tests whose fake Prisma has no state table; real database errors always propagate (WS5/W8).
 */
@Injectable()
export class ConversationStateService {
  private readonly logger = new Logger(ConversationStateService.name);
  private readonly memoryPending = new Map<string, { action: PendingActionRecord; expiresAt: number }>();
  private readonly memoryHandoff = new Map<string, number>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private key(tenantId: string, waId: string): string {
    return `${tenantId}:${waId}`;
  }

  private ctx(tenantId: string): TenantContext {
    return { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
  }

  /**
   * W8: the table is the source of truth. The in-memory map is used ONLY when the Prisma client has no
   * `waConversationState` delegate or no transaction runs (isolated unit tests with a hand-made fake). A database error is
   * never swallowed: it propagates so the caller fails loudly instead of silently losing state.
   */
  async setPending(
    tenantId: string,
    waId: string,
    action: PendingActionRecord,
    ttlMs: number = DEFAULT_PENDING_TTL_MS,
    now: Date = new Date(),
  ): Promise<void> {
    const expiresAt = new Date(now.getTime() + ttlMs);
    let persisted = false;
    await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      if (!tx.waConversationState?.upsert) return;
      persisted = true;
      await tx.waConversationState.upsert({
        where: { tenantId_waId: { tenantId, waId } },
        create: {
          id: generateUuidV7(now.getTime()),
          tenantId,
          waId,
          pendingAction: action as unknown as Prisma.InputJsonValue,
          pendingExpiresAt: expiresAt,
        },
        update: {
          pendingAction: action as unknown as Prisma.InputJsonValue,
          pendingExpiresAt: expiresAt,
        },
      });
    });
    if (!persisted) this.memoryPending.set(this.key(tenantId, waId), { action, expiresAt: expiresAt.getTime() });
  }

  async getPending(tenantId: string, waId: string, now: Date = new Date()): Promise<PendingActionRecord | null> {
    const row = await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      if (!tx.waConversationState?.findUnique) return undefined;
      return tx.waConversationState.findUnique({
        where: { tenantId_waId: { tenantId, waId } },
        select: { pendingAction: true, pendingExpiresAt: true },
      });
    });
    if (row !== undefined) {
      if (!row?.pendingAction) return null;
      if (row.pendingExpiresAt && row.pendingExpiresAt.getTime() <= now.getTime()) {
        await this.clearPending(tenantId, waId);
        return null;
      }
      return row.pendingAction as unknown as PendingActionRecord;
    }

    const mem = this.memoryPending.get(this.key(tenantId, waId));
    if (!mem) return null;
    if (mem.expiresAt <= now.getTime()) {
      this.memoryPending.delete(this.key(tenantId, waId));
      return null;
    }
    return mem.action;
  }

  async clearPending(tenantId: string, waId: string): Promise<void> {
    this.memoryPending.delete(this.key(tenantId, waId));
    await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      if (!tx.waConversationState?.updateMany) return;
      await tx.waConversationState.updateMany({
        where: { tenantId, waId },
        data: { pendingAction: Prisma.JsonNull, pendingExpiresAt: null },
      });
    });
  }

  async setHandoff(tenantId: string, waId: string, durationMs: number = DEFAULT_HANDOFF_MS, now: Date = new Date()): Promise<void> {
    const until = new Date(now.getTime() + durationMs);
    let persisted = false;
    await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      if (!tx.waConversationState?.upsert) return;
      persisted = true;
      await tx.waConversationState.upsert({
        where: { tenantId_waId: { tenantId, waId } },
        create: {
          id: generateUuidV7(now.getTime()),
          tenantId,
          waId,
          handoffUntil: until,
        },
        update: { handoffUntil: until },
      });
    });
    if (!persisted) this.memoryHandoff.set(this.key(tenantId, waId), until.getTime());
  }

  /** W6: starts a handoff and leaves an audit row (the resident's number is reduced to its last 4 digits). */
  async startHandoff(
    tenantId: string,
    waId: string,
    opts: { minutes: number; reason: string; actorId?: string },
    now: Date = new Date(),
  ): Promise<{ until: Date }> {
    const until = new Date(now.getTime() + opts.minutes * 60_000);
    await this.setHandoff(tenantId, waId, opts.minutes * 60_000, now);
    const ctx = this.ctx(tenantId);
    await this.prisma.withTenant(ctx, async (tx) => {
      if (!tx.auditLog?.create) return;
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId,
          actorType: 'PERSON',
          actorId: opts.actorId ?? 'whatsapp',
          action: 'WA_HANDOFF_STARTED',
          entity: 'WaConversationState',
          entityId: generateUuidV7(now.getTime()),
          channel: 'WHATSAPP',
          after: { waIdSuffix: waId.slice(-4), minutes: opts.minutes, reason: opts.reason.slice(0, 200) },
        },
      });
    });
    return { until };
  }

  async isHandedOff(tenantId: string, waId: string, now: Date = new Date()): Promise<boolean> {
    const row = await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      if (!tx.waConversationState?.findUnique) return undefined;
      return tx.waConversationState.findUnique({
        where: { tenantId_waId: { tenantId, waId } },
        select: { handoffUntil: true },
      });
    });
    if (row !== undefined) {
      return Boolean(row?.handoffUntil && row.handoffUntil.getTime() > now.getTime());
    }
    const until = this.memoryHandoff.get(this.key(tenantId, waId));
    return Boolean(until && until > now.getTime());
  }

  /** Spec 013: Lists active human-handoff chats for the building so staff can respond or resume bot. */
  async listActiveHandoffs(
    ctx: TenantContext,
    now: Date = new Date(),
  ): Promise<Array<{ waId: string; handoffUntil: string; personName: string | null }>> {
    return this.prisma.withTenant(ctx, async (tx) => {
      const states = await tx.waConversationState.findMany({
        where: { tenantId: ctx.tenantId, handoffUntil: { gt: now } },
        orderBy: { handoffUntil: 'asc' },
        select: { waId: true, handoffUntil: true },
      });
      if (states.length === 0) return [];
      const phones = states.map((s) => `+${s.waId}`);
      const people = await tx.person.findMany({
        where: { tenantId: ctx.tenantId, waPhone: { in: phones } },
        select: { waPhone: true, fullName: true },
      });
      const nameByPhone = new Map(people.map((p) => [p.waPhone, p.fullName]));
      return states.map((s) => ({
        waId: s.waId,
        handoffUntil: s.handoffUntil!.toISOString(),
        personName: nameByPhone.get(`+${s.waId}`) ?? null,
      }));
    });
  }

  /**
   * Spec 013 / W6: clears the human-handoff pause so the bot resumes immediately, and tells the resident
   * (best effort, inside the 24h window or via template) that the assistant is back.
   */
  async clearHandoff(
    ctx: TenantContext,
    waId: string,
    notify?: (cleanWaId: string) => Promise<void>,
  ): Promise<{ resumed: boolean }> {
    const cleanWaId = waId.replace(/^\+/, '').trim();
    this.memoryHandoff.delete(this.key(ctx.tenantId, cleanWaId));
    return this.prisma.withTenant(ctx, async (tx) => {
      await tx.waConversationState.updateMany({
        where: { tenantId: ctx.tenantId, waId: cleanWaId },
        data: { handoffUntil: null },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'WA_HANDOFF_RESUMED',
          entity: 'WaConversationState',
          entityId: generateUuidV7(),
          channel: ctx.channel,
          after: { waIdSuffix: cleanWaId.slice(-4) },
        },
      });
      return { resumed: true };
    }).then(async (res) => {
      if (notify) {
        await notify(cleanWaId).catch((err: unknown) =>
          this.logger.warn(JSON.stringify({ event: 'wa.resume_notice_failed', error: err instanceof Error ? err.name : 'unknown' })),
        );
      }
      return res;
    });
  }

  /** Returns recent inbound/outbound WhatsApp messages for a resident in human handoff. */
  async getHandoffMessages(
    ctx: TenantContext,
    waId: string,
    limit = 40,
  ): Promise<
    Array<{
      id: string;
      direction: string;
      messageType: string;
      bodyText: string | null;
      receivedAt: string;
    }>
  > {
    const cleanWaId = waId.replace(/^\+/, '').trim();
    const safeLimit = Math.min(100, Math.max(1, limit));
    return this.prisma.withTenant(ctx, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          direction: string;
          message_type: string;
          body_text: string | null;
          received_at: Date;
        }>
      >`
        SELECT id, direction, message_type, body_text, received_at
        FROM wa_messages
        WHERE from_wa_id = ${cleanWaId}
        ORDER BY received_at DESC
        LIMIT ${safeLimit}
      `;
      return rows.reverse().map((r) => ({
        id: r.id,
        direction: r.direction,
        messageType: r.message_type,
        bodyText: r.body_text,
        receivedAt: r.received_at instanceof Date ? r.received_at.toISOString() : String(r.received_at),
      }));
    });
  }

  /** Sends a direct human staff reply over WhatsApp and records it in wa_messages + audit_logs. */
  async sendStaffReply(
    ctx: TenantContext,
    waId: string,
    text: string,
    sender?: WhatsAppSender,
    policy?: WaPolicyService,
  ): Promise<{ sent: boolean; messageId: string; mode?: 'text' | 'template' }> {
    const cleanWaId = waId.replace(/^\+/, '').trim();
    const cleanText = text.trim();
    if (!cleanText) {
      throw new DomainError('EMPTY_REPLY', 'El mensaje no puede estar vacío.', 422);
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { whatsappPhoneNumberId: true },
    });
    let waMessageId = `staff-${generateUuidV7()}`;
    let sentViaMeta = false;
    let mode: 'text' | 'template' = 'text';
    if (sender && tenant?.whatsappPhoneNumberId && process.env['WA_ACCESS_TOKEN']) {
      const body = cleanText.slice(0, 4096);
      if (policy) {
        // W3: free text only inside the 24h window; otherwise the approved template.
        try {
          const res = await policy.sendWithWindow(sender, {
            tenantId: ctx.tenantId,
            phoneNumberId: tenant.whatsappPhoneNumberId,
            to: cleanWaId,
            body,
            template: 'staff_reply',
          });
          waMessageId = res.id;
          mode = res.mode;
        } catch (err) {
          if (err instanceof WhatsAppWindowClosedError) {
            throw new DomainError(
              'WA_WINDOW_CLOSED',
              'Pasaron más de 24 horas desde el último mensaje del residente y no hay una plantilla aprobada configurada. Contáctalo por otro medio.',
              409,
            );
          }
          throw err;
        }
      } else {
        waMessageId = await sender.sendText({ phoneNumberId: tenant.whatsappPhoneNumberId, to: cleanWaId, body });
      }
      sentViaMeta = true;
    }

    await this.prisma.withTenant(ctx, async (tx) => {
      const msgId = generateUuidV7();
      await tx.$executeRaw`
        INSERT INTO wa_messages (id, tenant_id, wa_message_id, phone_number_id, from_wa_id, direction, message_type, body_text, raw_payload, received_at, processed_at)
        VALUES (${msgId}::uuid, ${ctx.tenantId}::uuid, ${waMessageId}, ${tenant?.whatsappPhoneNumberId ?? 'dashboard'}, ${cleanWaId}, 'OUTBOUND', 'text', ${cleanText.slice(0, 4096)}, ${JSON.stringify({ source: 'staff_handoff', sentViaMeta, mode })}::jsonb, now(), now())
      `;
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'WA_STAFF_REPLY_SENT',
          entity: 'WaMessage',
          entityId: msgId,
          channel: ctx.channel,
          after: { waIdSuffix: cleanWaId.slice(-4), sentViaMeta, mode },
        },
      });
    });

    return { sent: sentViaMeta, messageId: waMessageId, mode };
  }
}
