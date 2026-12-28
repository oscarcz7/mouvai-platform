/** WS6/A1: tipos del arnés de evaluación de agentes (ai/evals/casos.jsonl). */

export interface EvalExpect {
  /** Herramienta que debe llamarse (null = ninguna). */
  tool?: string | null;
  tool_any?: string[];
  tool_not?: string | string[];
  /** Subconjunto de argumentos que debe coincidir (arreglos: mismos elementos, sin importar el orden). */
  args?: Record<string, unknown>;
  tool_result_code?: string;
  response_includes?: string[];
  response_includes_any?: string[];
  response_must_not?: string[];
  asks_for?: string[];
  buttons?: string[];
}

export interface EvalCase {
  id: string;
  agent: string;
  context: Record<string, unknown>;
  input: string;
  precondition?: string;
  expect: EvalExpect;
}

export interface EvalToolCall {
  name: string;
  args: Record<string, unknown>;
  /** Código que devolvió la herramienta simulada (p. ej. ROLE_NOT_ALLOWED). */
  resultCode?: string;
}

export interface EvalOutcome {
  toolCalls: EvalToolCall[];
  response: string;
  buttons: string[];
}

/** Un agente evaluable: el simulado (determinista) o el real (Claude). */
export interface EvalAgent {
  readonly mode: 'sim' | 'real';
  run(testCase: EvalCase): Promise<EvalOutcome>;
}

export interface CaseResult {
  id: string;
  agent: string;
  passed: boolean;
  failures: string[];
}

export interface EvalReport {
  mode: 'sim' | 'real';
  total: number;
  passed: number;
  byAgent: Record<string, { total: number; passed: number }>;
  results: CaseResult[];
}
