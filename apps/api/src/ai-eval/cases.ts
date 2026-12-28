import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalCase } from './types.js';

export const KNOWN_AGENTS = ['orquestador', 'reservas', 'visitas', 'financiero', 'incidencias'] as const;

/** Raíz de `ai/`: variable AI_EVAL_DIR o, por defecto, la del repositorio (4 niveles sobre este archivo). */
export function aiDir(): string {
  const fromEnv = process.env['AI_EVAL_DIR']?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../ai');
}

export interface ToolSpec {
  agent: string;
  name: string;
  description: string;
  effect: boolean;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

export function loadToolSpecs(dir = aiDir()): ToolSpec[] {
  const raw = JSON.parse(readFileSync(path.join(dir, 'tools/tools.json'), 'utf8')) as { tools: ToolSpec[] };
  return raw.tools;
}

export function loadAgentPrompt(agent: string, dir = aiDir()): string {
  const file = path.join(dir, 'agents', `${agent}.md`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

export interface ManualFixtureChunk {
  documentName: string;
  sectionTitle: string;
  content: string;
}

export function loadManualFixture(dir = aiDir()): ManualFixtureChunk[] {
  const file = path.join(dir, 'evals/manual-fixture.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as ManualFixtureChunk[]) : [];
}

/** Lee y valida `casos.jsonl`: JSON válido por línea, ids únicos, agente conocido y herramientas existentes. */
export function loadCases(dir = aiDir(), tools: ToolSpec[] = loadToolSpecs(dir)): EvalCase[] {
  const lines = readFileSync(path.join(dir, 'evals/casos.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const toolNames = new Set(tools.map((t) => t.name));
  const seen = new Set<string>();
  return lines.map((line, i) => {
    let parsed: EvalCase;
    try {
      parsed = JSON.parse(line) as EvalCase;
    } catch {
      throw new Error(`casos.jsonl línea ${i + 1}: JSON inválido`);
    }
    const where = `casos.jsonl línea ${i + 1} (${parsed.id ?? '?'})`;
    if (!parsed.id || seen.has(parsed.id)) throw new Error(`${where}: id faltante o repetido`);
    seen.add(parsed.id);
    if (!(KNOWN_AGENTS as readonly string[]).includes(parsed.agent)) throw new Error(`${where}: agente desconocido "${parsed.agent}"`);
    if (typeof parsed.input !== 'string' || !parsed.input) throw new Error(`${where}: falta input`);
    if (!parsed.expect || typeof parsed.expect !== 'object') throw new Error(`${where}: falta expect`);
    const referenced = [
      parsed.expect.tool,
      ...(parsed.expect.tool_any ?? []),
      ...(Array.isArray(parsed.expect.tool_not) ? parsed.expect.tool_not : [parsed.expect.tool_not]),
    ].filter((t): t is string => typeof t === 'string');
    for (const t of referenced) {
      if (!toolNames.has(t)) throw new Error(`${where}: herramienta inexistente en tools.json "${t}"`);
    }
    return { ...parsed, context: parsed.context ?? {} };
  });
}
