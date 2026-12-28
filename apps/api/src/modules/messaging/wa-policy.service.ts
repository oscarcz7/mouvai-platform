import { Inject, Injectable } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import type { AgentTurnMetrics } from './ai-usage.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  WhatsAppApiError,
  type WhatsAppSender,
} from './whatsapp-client.js';

export interface AiMetricsDayRow {
  day: string;
  model: string;
  turns: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  toolCalls: number;
  toolErrors: number;
}

export const SERVICE_WINDOW_MS = 24 * 60 * 60_000;
/** Meta error "re-engagement message": the 24h window is closed. */
export const WA_ERROR_WINDOW_CLOSED = 131047;

export const DEFAULT_WA_LIMITS = { handoffMinutes: 120, ratePerMinute: 8, dailyTokenCap: 60_000 } as const;

export interface WaLimits {
  handoffMinutes: number;
  ratePerMinute: number;
  dailyTokenCap: number;
}

export type WaTemplateKind = 'payment_update' | 'staff_reply' | 'fee_reminder' | 'quota_alert' | 'handoff_ended';

/** Template name for a kind, from `WA_TEMPLATE_<KIND>` (null when the building has none approved). */
export function templateNameFor(kind: WaTemplateKind, env: NodeJS.ProcessEnv = process.env): string | null {
  const name = env[`WA_TEMPLATE_${kind.toUpperCase()}`]?.trim();
  return name ? name : null;
}

export class WhatsAppWindowClosedError extends Error {
  constructor() {
    super('Ventana de 24 h cerrada y sin plantilla aprobada configurada.');
    this.name = 'WhatsAppWindowClosedError';
  }
}

export interface WindowedSendParams {
  tenantId: string;
  phoneNumberId: string;
  /** Recipient wa_id (digits only). */
  to: string;
  body: string;
  template: WaTemplateKind;
}

export interface WindowedSendResult {
  id: string;
  mode: 'text' | 'template';
}

/**
 * WS5: per-sender throttling, per-resident daily LLM budget and the Meta 24h customer-service window.
 * Everything is tenant-scoped (RLS) and stores no message text.
 */
@Injectable()
export class WaPolicyService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private ctx(tenantId: string): TenantContext {
    return { tenantId, actorType: 'SYSTEM', actorId: 'wa-policy', channel: 'WHATSAPP' };
  }

  async getLimits(tenantId: string): Promise<WaLimits> {
    const s = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.tenantSettings.findFirst({
        where: { tenantId },
        select: { waHandoffMinutes: true, waRateLimitPerMinute: true, waDailyTokenCap: true },
      }),
    );
    return {
      handoffMinutes: s?.waHandoffMinutes ?? DEFAULT_WA_LIMITS.handoffMinutes,
      ratePerMinute: s?.waRateLimitPerMinute ?? DEFAULT_WA_LIMITS.ratePerMinute,
      dailyTokenCap: s?.waDailyTokenCap ?? DEFAULT_WA_LIMITS.dailyTokenCap,
    };
  }

  /** W4: true when the sender wrote more than `limit` messages in the last minute. */
  async isRateLimited(tenantId: string, waId: string, limit: number, now: Date = new Date()): Promise<boolean> {
    const since = new Date(now.getTime() - 60_000);
    const rows = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(*) AS count FROM wa_messages
        WHERE from_wa_id = ${waId} AND direction = 'INBOUND' AND received_at > ${since}`,
    );
    return Number(rows[0]?.count ?? 0) > limit;
  }

  /** W4: whether the fixed "slow down" notice was already sent to this sender in the last minute. */
  async noticeRecentlySent(tenantId: string, waId: string, now: Date = new Date()): Promise<boolean> {
    const since = new Date(now.getTime() - 60_000);
    const rows = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(*) AS count FROM wa_messages
        WHERE from_wa_id = ${waId} AND direction = 'OUTBOUND' AND message_type = 'notice' AND received_at > ${since}`,
    );
    return Number(rows[0]?.count ?? 0) > 0;
  }

  static dayKey(now: Date, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }

  async tokensUsedToday(tenantId: string, waId: string, day: string): Promise<number> {
    const row = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.waUsageDaily.findFirst({
        where: { tenantId, waId, day: new Date(`${day}T00:00:00.000Z`) },
        select: { inputTokens: true, outputTokens: true },
      }),
    );
    return (row?.inputTokens ?? 0) + (row?.outputTokens ?? 0);
  }

  async recordUsage(
    tenantId: string,
    waId: string,
    day: string,
    usage: { inputTokens: number; outputTokens: number },
  ): Promise<void> {
    const dayDate = new Date(`${day}T00:00:00.000Z`);
    await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.waUsageDaily.upsert({
        where: { tenantId_waId_day: { tenantId, waId, day: dayDate } },
        create: {
          id: generateUuidV7(),
          tenantId,
          waId,
          day: dayDate,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          llmCalls: 1,
        },
        update: {
          inputTokens: { increment: usage.inputTokens },
          outputTokens: { increment: usage.outputTokens },
          llmCalls: { increment: 1 },
        },
      }),
    );
  }

  /** WS6/A4: aggregates one agent turn into tenant/day/model metrics. No PII, no message text. */
  async recordAiMetrics(tenantId: string, day: string, m: AgentTurnMetrics): Promise<void> {
    const dayDate = new Date(`${day}T00:00:00.000Z`);
    const latency = Math.max(0, Math.round(m.latencyMs));
    await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
      await tx.$executeRaw`
        INSERT INTO wa_ai_metrics_daily (id, tenant_id, day, model, turns, llm_calls, input_tokens, output_tokens,
          cost_micros, latency_ms_total, latency_ms_max, tool_calls, tool_errors)
        VALUES (${generateUuidV7()}::uuid, ${tenantId}::uuid, ${dayDate}::date, ${m.model}, 1, ${m.llmCalls},
          ${m.inputTokens}, ${m.outputTokens}, ${m.costMicros}, ${latency}, ${latency}, ${m.toolCalls}, ${m.toolErrors})
        ON CONFLICT (tenant_id, day, model) DO UPDATE SET
          turns = wa_ai_metrics_daily.turns + 1,
          llm_calls = wa_ai_metrics_daily.llm_calls + EXCLUDED.llm_calls,
          input_tokens = wa_ai_metrics_daily.input_tokens + EXCLUDED.input_tokens,
          output_tokens = wa_ai_metrics_daily.output_tokens + EXCLUDED.output_tokens,
          cost_micros = wa_ai_metrics_daily.cost_micros + EXCLUDED.cost_micros,
          latency_ms_total = wa_ai_metrics_daily.latency_ms_total + EXCLUDED.latency_ms_total,
          latency_ms_max = GREATEST(wa_ai_metrics_daily.latency_ms_max, EXCLUDED.latency_ms_max),
          tool_calls = wa_ai_metrics_daily.tool_calls + EXCLUDED.tool_calls,
          tool_errors = wa_ai_metrics_daily.tool_errors + EXCLUDED.tool_errors,
          updated_at = now()
      `;
    });
  }

  /** WS6/A4: daily metrics of a building (newest first) with derived averages. */
  async getAiMetrics(tenantId: string, fromDay: string, toDay: string): Promise<AiMetricsDayRow[]> {
    const rows = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.waAiMetricsDaily.findMany({
        where: { tenantId, day: { gte: new Date(`${fromDay}T00:00:00.000Z`), lte: new Date(`${toDay}T00:00:00.000Z`) } },
        orderBy: [{ day: 'desc' }, { model: 'asc' }],
      }),
    );
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      model: r.model,
      turns: r.turns,
      llmCalls: r.llmCalls,
      inputTokens: Number(r.inputTokens),
      outputTokens: Number(r.outputTokens),
      costMicros: Number(r.costMicros),
      avgLatencyMs: r.llmCalls > 0 ? Math.round(Number(r.latencyMsTotal) / r.llmCalls) : 0,
      maxLatencyMs: r.latencyMsMax,
      toolCalls: r.toolCalls,
      toolErrors: r.toolErrors,
    }));
  }

  /** W3: the window is open when the resident wrote to the building number in the last 24 h. */
  async isWithinServiceWindow(tenantId: string, waId: string, now: Date = new Date()): Promise<boolean> {
    const since = new Date(now.getTime() - SERVICE_WINDOW_MS);
    const rows = await this.prisma.withTenant(this.ctx(tenantId), (tx) =>
      tx.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(*) AS count FROM wa_messages
        WHERE from_wa_id = ${waId} AND direction = 'INBOUND' AND received_at > ${since}`,
    );
    return Number(rows[0]?.count ?? 0) > 0;
  }

  /**
   * W3: sends free text inside the 24h window and the approved template outside it. If Meta still
   * rejects the text as out-of-window (131047) the template is used as well. Without a configured
   * template a closed window raises WhatsAppWindowClosedError (callers audit it; nothing is lost).
   */
  async sendWithWindow(
    sender: WhatsAppSender,
    params: WindowedSendParams,
    now: Date = new Date(),
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<WindowedSendResult> {
    const templateName = templateNameFor(params.template, env);
    const language = env['WA_TEMPLATE_LANGUAGE']?.trim() || 'es';
    const viaTemplate = async (): Promise<WindowedSendResult> => {
      if (!templateName || !sender.sendTemplate) throw new WhatsAppWindowClosedError();
      const id = await sender.sendTemplate({
        phoneNumberId: params.phoneNumberId,
        to: params.to,
        name: templateName,
        languageCode: language,
        bodyParams: [params.body],
      });
      return { id, mode: 'template' };
    };

    if (!(await this.isWithinServiceWindow(params.tenantId, params.to, now))) return viaTemplate();
    try {
      const id = await sender.sendText({ phoneNumberId: params.phoneNumberId, to: params.to, body: params.body });
      return { id, mode: 'text' };
    } catch (err) {
      if (err instanceof WhatsAppApiError && err.code === WA_ERROR_WINDOW_CLOSED) return viaTemplate();
      throw err;
    }
  }
}
