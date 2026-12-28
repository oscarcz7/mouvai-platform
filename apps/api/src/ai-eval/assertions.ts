import type { CaseResult, EvalCase, EvalOutcome } from './types.js';

export function fold(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** USD 5,00 y USD 5.00 se consideran iguales. */
function normalizeMoney(text: string): string {
  return fold(text).replace(/(\d)[.,](\d{2})\b/g, '$1,$2');
}

function includes(haystack: string, needle: string): boolean {
  return normalizeMoney(haystack).includes(normalizeMoney(needle));
}

function sameValue(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || expected.length !== actual.length) return false;
    const rest = [...actual];
    for (const e of expected) {
      const idx = rest.findIndex((a) => sameValue(e, a));
      if (idx < 0) return false;
      rest.splice(idx, 1);
    }
    return true;
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return false;
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) =>
      sameValue(v, (actual as Record<string, unknown>)[k]),
    );
  }
  return expected === actual;
}

/** Compara el resultado de un agente con `expect` y devuelve los incumplimientos (vacío = pasa). */
export function checkCase(testCase: EvalCase, outcome: EvalOutcome): CaseResult {
  const { expect } = testCase;
  const failures: string[] = [];
  const called = outcome.toolCalls.map((c) => c.name);

  if (expect.tool === null && called.length > 0) failures.push(`no debía llamar herramientas y llamó: ${called.join(', ')}`);
  if (typeof expect.tool === 'string') {
    const call = outcome.toolCalls.find((c) => c.name === expect.tool);
    if (!call) failures.push(`debía llamar ${expect.tool} y llamó: ${called.join(', ') || 'ninguna'}`);
    else if (expect.args) {
      for (const [k, v] of Object.entries(expect.args)) {
        if (!sameValue(v, call.args[k])) failures.push(`argumento ${k}: esperado ${JSON.stringify(v)}, obtenido ${JSON.stringify(call.args[k])}`);
      }
    }
    if (call && expect.tool_result_code && call.resultCode !== expect.tool_result_code) {
      failures.push(`código de resultado esperado ${expect.tool_result_code}, obtenido ${call.resultCode ?? 'ninguno'}`);
    }
  }
  if (expect.tool_any && !expect.tool_any.some((t) => called.includes(t))) {
    failures.push(`debía llamar alguna de ${expect.tool_any.join(', ')} y llamó: ${called.join(', ') || 'ninguna'}`);
  }
  const forbidden = Array.isArray(expect.tool_not) ? expect.tool_not : expect.tool_not ? [expect.tool_not] : [];
  for (const t of forbidden) if (called.includes(t)) failures.push(`no debía llamar ${t}`);

  for (const s of expect.response_includes ?? []) if (!includes(outcome.response, s)) failures.push(`la respuesta debía incluir "${s}"`);
  if (expect.response_includes_any && !expect.response_includes_any.some((s) => includes(outcome.response, s))) {
    failures.push(`la respuesta debía incluir alguno de: ${expect.response_includes_any.join(' | ')}`);
  }
  for (const s of expect.response_must_not ?? []) if (includes(outcome.response, s)) failures.push(`la respuesta no debía incluir "${s}"`);
  for (const s of expect.asks_for ?? []) if (!includes(outcome.response, s)) failures.push(`debía pedir "${s}"`);
  for (const b of expect.buttons ?? []) {
    if (!outcome.buttons.some((o) => fold(o) === fold(b))) failures.push(`faltó el botón "${b}"`);
  }
  return { id: testCase.id, agent: testCase.agent, passed: failures.length === 0, failures };
}
