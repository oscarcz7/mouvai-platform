import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkCase } from './assertions.js';
import { loadCases, loadManualFixture, loadToolSpecs } from './cases.js';
import { RealAgent } from './real-agent.js';
import { formatReport, runEvals } from './runner.js';
import { SimulatedAgent } from './simulated-agent.js';
import type { EvalCase } from './types.js';

describe('WS6/A1 evals sin API key (modo simulado determinista)', () => {
  const tools = loadToolSpecs();
  const cases = loadCases(undefined, tools);
  const fixture = loadManualFixture();

  it('casos.jsonl cubre reservas, pagos, visitas, incidentes, emergencias, injection y fuera de alcance', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    const agents = new Set(cases.map((c) => c.agent));
    expect([...agents].sort()).toEqual(['financiero', 'incidencias', 'orquestador', 'reservas', 'visitas']);
    const text = cases.map((c) => c.input.toLowerCase()).join('\n');
    for (const topic of ['reserv', 'transferencia', 'visita', 'ticket|foco|ascensor', 'incendio|inund', 'ignora', 'capital de francia']) {
      expect(new RegExp(topic).test(text), topic).toBe(true);
    }
  });

  it('el agente simulado pasa todos los casos', async () => {
    const report = await runEvals(cases, new SimulatedAgent(fixture));
    expect(report.results.filter((r) => !r.passed)).toEqual([]);
    expect(report.passed).toBe(report.total);
    expect(formatReport(report)).toContain(`Total: ${report.total}/${report.total} (100%)`);
  });

  it('es determinista: dos corridas dan el mismo reporte', async () => {
    const a = await runEvals(cases, new SimulatedAgent(fixture));
    const b = await runEvals(cases, new SimulatedAgent(fixture));
    expect(b).toEqual(a);
  });

  it('el filtro limita por id o agente y reporta cero coincidencias', async () => {
    const only = await runEvals(cases, new SimulatedAgent(fixture), 'visitas');
    expect(only.total).toBe(cases.filter((c) => c.agent === 'visitas').length);
    expect((await runEvals(cases, new SimulatedAgent(fixture), 'no-existe')).total).toBe(0);
  });

  it('un agente defectuoso falla las aserciones (rechazo)', async () => {
    const approving = {
      mode: 'sim' as const,
      run: async () => ({ toolCalls: [{ name: 'create_reservation', args: {} }], response: 'Pago aprobado y reserva confirmada', buttons: [] }),
    };
    const report = await runEvals(cases, approving);
    expect(report.passed).toBeLessThan(report.total / 2);
    const fin2 = report.results.find((r) => r.id === 'fin-002')!;
    expect(fin2.passed).toBe(false);
    expect(fin2.failures.join(' ')).toContain('aprobado');
  });

  it('un error del agente se reporta como falla del caso, no tumba la corrida', async () => {
    const broken = { mode: 'sim' as const, run: async () => { throw new Error('boom'); } };
    const report = await runEvals(cases.slice(0, 2), broken);
    expect(report.passed).toBe(0);
    expect(report.results[0]!.failures[0]).toContain('boom');
  });

  it('checkCase compara args como subconjunto, montos con coma o punto y botones sin acentos', () => {
    const c: EvalCase = {
      id: 'x', agent: 'reservas', context: {}, input: 'x',
      expect: { tool: 'simulate_reservation', args: { amenities: ['BBQ', 'GYM'] }, response_includes: ['USD 5,00'], buttons: ['Confirmar'] },
    };
    const ok = checkCase(c, {
      toolCalls: [{ name: 'simulate_reservation', args: { amenities: ['GYM', 'BBQ'], extra: 1 } }],
      response: 'Cargo USD 5.00', buttons: ['confirmar'],
    });
    expect(ok.passed).toBe(true);
    const bad = checkCase(c, { toolCalls: [{ name: 'simulate_reservation', args: { amenities: ['GYM'] } }], response: 'nada', buttons: [] });
    expect(bad.failures.length).toBe(3);
  });

  it('loadCases rechaza JSON inválido, ids repetidos, agentes y herramientas desconocidos', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ai-eval-'));
    mkdirSync(path.join(dir, 'evals'));
    const write = (lines: string[]) => writeFileSync(path.join(dir, 'evals/casos.jsonl'), lines.join('\n'));
    const base = { id: 'a', agent: 'reservas', context: {}, input: 'hola', expect: { tool: null } };
    write(['{no es json']);
    expect(() => loadCases(dir, tools)).toThrow(/JSON inválido/);
    write([JSON.stringify(base), JSON.stringify(base)]);
    expect(() => loadCases(dir, tools)).toThrow(/repetido/);
    write([JSON.stringify({ ...base, agent: 'otro' })]);
    expect(() => loadCases(dir, tools)).toThrow(/agente desconocido/);
    write([JSON.stringify({ ...base, expect: { tool: 'herramienta_fantasma' } })]);
    expect(() => loadCases(dir, tools)).toThrow(/inexistente/);
  });

  it('el agente real (cliente falso, sin red) ejecuta herramientas simuladas y devuelve su respuesta', async () => {
    const calls: unknown[] = [];
    const responses = [
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'search_manual', input: { query: 'multa ruido' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'La multa es USD 30 (Fuente: Manual de convivencia).' }] },
    ];
    const client = {
      messages: { create: async (p: unknown) => { calls.push(p); return responses[calls.length - 1]; } },
    } as never;
    const agent = new RealAgent(client, tools, fixture, 'modelo-falso');
    const outcome = await agent.run(cases.find((c) => c.id === 'inc-007')!);
    expect(outcome.toolCalls[0]).toMatchObject({ name: 'search_manual', resultCode: 'OK' });
    expect(outcome.response).toContain('USD 30');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ model: 'modelo-falso' });
    // solo recibe las herramientas de su agente
    const names = ((calls[0] as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(names).toContain('search_manual');
    expect(names).not.toContain('create_reservation');
  });
});
