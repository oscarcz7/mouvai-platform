export const CONVERSATION_AGENT = Symbol('CONVERSATION_AGENT');

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

export interface InteractiveButtonOption {
  id: string;
  title: string;
}

export interface DirectOutboundMessage {
  id: string;
  messageType: 'image' | 'interactive';
  bodyText: string;
}

/** Tools the model may call for one turn. `run` returns the text the model reads back. */
export interface ConversationTools {
  definitions: ToolDefinition[];
  run(name: string, input: unknown): Promise<string>;
  /**
   * Answers a message in code before the model is called (e.g. a yes/no or button click to a pending proposal).
   * Returns null when the model should handle the message.
   */
  preempt?(text: string, interactiveId?: string | null): Promise<string | null>;
  /**
   * If a tool already sent the final WhatsApp message (e.g. QR image with full caption),
   * returns its metadata so InboundReplyService skips sending a duplicate text message.
   */
  consumeDirectOutbound?(): DirectOutboundMessage | null;
  /**
   * If a tool created a pending action that should be confirmed with native WhatsApp buttons,
   * returns the buttons to attach to the agent's text reply.
   */
  consumeReplyButtons?(): InteractiveButtonOption[] | null;
}

export interface ConversationHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

/** WS6/A4: resumen del turno entregado una sola vez al terminar (también si falló). */
export type { AgentTurnMetrics } from './ai-usage.js';

export interface ConversationTurn {
  tenantId: string;
  /** Resident's wa_id. Used to identify the person; never logged. */
  fromWaId: string;
  text: string;
  /** Present when the resident is identified and may use tools; absent for anonymous contacts. */
  tools?: ConversationTools;
  /** Recent messages of this resident, oldest first, so follow-ups ("a las 7") have context. */
  history?: ConversationHistoryItem[];
  /** Building-level context (name, hours, amenities catalog). Stable across turns -> prompt-cached. */
  staticContext?: string;
  /** Turn-level context (resident name, unit, role, current local date & time). Not cached. */
  dynamicContext?: string;
  /** Building IANA timezone (defaults to America/Guayaquil when omitted). */
  timezone?: string;
  /** WS5/W4: called after every model call with its token usage so the daily budget can be tracked. */
  onUsage?(usage: { inputTokens: number; outputTokens: number }): void;
  /** WS6/A4: latencia, costo estimado y errores de herramientas del turno (sin PII). */
  onMetrics?(metrics: import('./ai-usage.js').AgentTurnMetrics): void;
}

/**
 * Produces the reply to one resident message. The LLM interprets the message and proposes
 * actions; the code decides what is allowed (ADR-0003).
 */
export interface ConversationAgent {
  reply(turn: ConversationTurn): Promise<string>;
}

/**
 * Placeholder until the Claude-backed agent is wired (needs ANTHROPIC_API_KEY). It never
 * pretends to be an assistant: it says the automatic replies are not active yet.
 */
export class PlaceholderConversationAgent implements ConversationAgent {
  async reply(): Promise<string> {
    return 'Recibimos tu mensaje. El asistente automático todavía no está activo; el equipo de administración te responderá pronto.';
  }
}
