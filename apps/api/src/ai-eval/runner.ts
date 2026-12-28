import { checkCase } from './assertions.js';
import type { CaseResult, EvalAgent, EvalCase, EvalReport } from './types.js';

export async function runEvals(cases: EvalCase[], agent: EvalAgent, filter?: string): Promise<EvalReport> {
  const selected = filter ? cases.filter((c) => c.id.includes(filter) || c.agent === filter) : cases;
  const results: CaseResult[] = [];
  for (const testCase of selected) {
    try {
      results.push(checkCase(testCase, await agent.run(testCase)));
    } catch (err) {
      results.push({
        id: testCase.id,
        agent: testCase.agent,
        passed: false,
        failures: [`error al ejecutar el caso: ${err instanceof Error ? err.message : 'desconocido'}`],
      });
    }
  }
  const byAgent: EvalReport['byAgent'] = {};
  for (const r of results) {
    const entry = (byAgent[r.agent] ??= { total: 0, passed: 0 });
    entry.total++;
    if (r.passed) entry.passed++;
  }
  return {
    mode: agent.mode,
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    byAgent,
    results,
  };
}

export function formatReport(report: EvalReport): string {
  const lines = [`Evals de agentes (modo ${report.mode === 'sim' ? 'simulado' : 'real'})`];
  for (const r of report.results.filter((x) => !x.passed)) {
    lines.push(`  FALLA ${r.id} (${r.agent})`);
    for (const f of r.failures) lines.push(`    - ${f}`);
  }
  lines.push('Por agente:');
  for (const [agent, s] of Object.entries(report.byAgent)) lines.push(`  ${agent}: ${s.passed}/${s.total}`);
  const pct = report.total === 0 ? 0 : Math.round((report.passed / report.total) * 100);
  lines.push(`Total: ${report.passed}/${report.total} (${pct}%)`);
  return lines.join('\n');
}
