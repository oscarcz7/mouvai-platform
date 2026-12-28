/**
 * WS6/A4: costo estimado y métricas por turno. Sin PII: solo conteos, tiempos y nombres de herramientas.
 * Los precios son una referencia para vigilar el gasto (USD por millón de tokens); ajusta aquí si cambian.
 */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
}

const PRICING: Array<{ match: RegExp; price: ModelPricing }> = [
  { match: /haiku/i, price: { inputPerMTok: 1, outputPerMTok: 5 } },
  { match: /opus/i, price: { inputPerMTok: 15, outputPerMTok: 75 } },
  { match: /sonnet/i, price: { inputPerMTok: 3, outputPerMTok: 15 } },
];
/** Modelo desconocido: se asume el precio de Sonnet para no subestimar el gasto. */
const FALLBACK_PRICE: ModelPricing = { inputPerMTok: 3, outputPerMTok: 15 };

export function pricingFor(model: string): ModelPricing {
  return PRICING.find((p) => p.match.test(model))?.price ?? FALLBACK_PRICE;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/** Costo estimado en micro-USD (1 USD = 1_000_000). Lectura de caché 0,1x; escritura de caché 1,25x. */
export function estimateCostMicros(model: string, usage: TokenUsage): number {
  const p = pricingFor(model);
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheCreationTokens ?? 0;
  const plainInput = Math.max(0, usage.inputTokens);
  const input = plainInput * p.inputPerMTok + cacheRead * p.inputPerMTok * 0.1 + cacheWrite * p.inputPerMTok * 1.25;
  const output = Math.max(0, usage.outputTokens) * p.outputPerMTok;
  return Math.round(input + output); // tokens * USD/MTok = micro-USD
}

export function formatCostUsd(micros: number): string {
  return `USD ${(micros / 1_000_000).toFixed(4)}`;
}

/** Resumen de un turno del agente (todas las rondas de modelo y herramientas). */
export interface AgentTurnMetrics {
  model: string;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  latencyMs: number;
  toolCalls: number;
  toolErrors: number;
  /** Herramientas que fallaron (nombres, sin argumentos). */
  failedTools: string[];
}

export function emptyTurnMetrics(model: string): AgentTurnMetrics {
  return {
    model,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    latencyMs: 0,
    toolCalls: 0,
    toolErrors: 0,
    failedTools: [],
  };
}
