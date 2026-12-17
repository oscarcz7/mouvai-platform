import { Inject, Injectable } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { WhatsAppSender } from './whatsapp-client.js';

const DEFAULT_PENDING_TTL_MS = 15 * 60_000;
const DEFAULT_HANDOFF_MS = 2 * 60 * 60_000; // 2 hours pause when staff takes over

export interface PendingActionRecord {
  kind: 'booking' | 'cancel_booking' | 'modify_booking' | 'visit' | 'ticket';
  proposedInTurn: string;
  payload: Record<string, unknown>;
}

/**
 * Persistent per-resident WhatsApp state (pending confirmation actions & human handoff pause).
 * Backed by PostgreSQL (`wa_conversation_states`, RLS-scoped) with an in-memory fallback for
 * unit tests that mock Prisma without the state table.
 */
@Injectable()
export class ConversationStateService {
  private readonly memoryPending = new Map<string, { action: PendingActionRecord; expiresAt: number }>();
  private readonly memoryHandoff = new Map<string, number>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private key(tenantId: string, waId: string): string {
    return `${tenantId}:${waId}`;
  }

  private ctx(tenantId: string): TenantContext {
    return { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
  }

  async setPending(
    tenantId: string,
    waId: string,
    action: PendingActionRecord,
    ttlMs: number = DEFAULT_PENDING_TTL_MS,
    now: Date = new Date(),
  ): Promise<void> {
    const expiresAt = new Date(now.getTime() + ttlMs);
    this.memoryPending.set(this.key(tenantId, waId), { action, expiresAt: expiresAt.getTime() });
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.upsert) return;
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
    } catch {
      // Fallback already persisted in memory for isolated unit tests.
    }
  }

  async getPending(tenantId: string, waId: string, now: Date = new Date()): Promise<PendingActionRecord | null> {
    try {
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
    } catch {
      // Fall through to memory store.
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
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.updateMany) return;
        await tx.waConversationState.updateMany({
          where: { tenantId, waId },
          data: { pendingAction: Prisma.JsonNull, pendingExpiresAt: null },
        });
      });
    } catch {
      // Ignored in isolated unit tests.
    }
  }

  async setHandoff(tenantId: string, waId: string, durationMs: number = DEFAULT_HANDOFF_MS, now: Date = new Date()): Promise<void> {
    const until = new Date(now.getTime() + durationMs);
    this.memoryHandoff.set(this.key(tenantId, waId), until.getTime());
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.upsert) return;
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
    } catch {
      // Ignored in isolated unit tests.
    }
  }

  async isHandedOff(tenantId: string, waId: string, now: Date = new Date()): Promise<boolean> {
    try {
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
    } catch {
      // Fall through to memory store.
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

  /** Spec 013: Clears human-handoff pause so the WhatsApp bot resumes responding immediately. */
  async clearHandoff(ctx: TenantContext, waId: string): Promise<{ resumed: boolean }> {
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
  ): Promise<{ sent: boolean; messageId: string }> {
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
    if (sender && tenant?.whatsappPhoneNumberId && process.env['WA_ACCESS_TOKEN']) {
      waMessageId = await sender.sendText({
        phoneNumberId: tenant.whatsappPhoneNumberId,
        to: cleanWaId,
        body: cleanText.slice(0, 4096),
      });
      sentViaMeta = true;
    }

    await this.prisma.withTenant(ctx, async (tx) => {
      const msgId = generateUuidV7();
      await tx.$executeRaw`
        INSERT INTO wa_messages (id, tenant_id, wa_message_id, phone_number_id, from_wa_id, direction, message_type, body_text, raw_payload, received_at, processed_at)
        VALUES (${msgId}::uuid, ${ctx.tenantId}::uuid, ${waMessageId}, ${tenant?.whatsappPhoneNumberId ?? 'dashboard'}, ${cleanWaId}, 'OUTBOUND', 'text', ${cleanText.slice(0, 4096)}, ${JSON.stringify({ source: 'staff_handoff', sentViaMeta })}::jsonb, now(), now())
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
          after: { waIdSuffix: cleanWaId.slice(-4), sentViaMeta },
        },
      });
    });

    return { sent: sentViaMeta, messageId: waMessageId };
  }
}
