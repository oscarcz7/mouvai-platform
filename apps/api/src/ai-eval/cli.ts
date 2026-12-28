import Anthropic from '@anthropic-ai/sdk';
import { aiDir, loadCases, loadManualFixture, loadToolSpecs } from './cases.js';
import { RealAgent } from './real-agent.js';
import { formatReport, runEvals } from './runner.js';
import { SimulatedAgent } from './simulated-agent.js';
import type { EvalAgent } from './types.js';

/**
 * pnpm ai:eval [--real] [--filter <id|agente>] [--min <0-1>]
 * Sin ANTHROPIC_API_KEY (o sin --real) corre el modo simulado determinista. El modo real gasta tokens.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | null => {
    const i = args.indexOf(name);
    return i >= 0 ? (args[i + 1] ?? '') : null;
  };
  const wantsReal = args.includes('--real') || process.env['AI_EVAL_MODE'] === 'real';
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (wantsReal && !apiKey) {
    console.error('Modo real solicitado pero falta ANTHROPIC_API_KEY. Quita --real para usar el modo simulado.');
    process.exit(2);
  }

  const dir = aiDir();
  const tools = loadToolSpecs(dir);
  const cases = loadCases(dir, tools);
  const fixture = loadManualFixture(dir);
  const agent: EvalAgent = wantsReal
    ? new RealAgent(new Anthropic({ apiKey: apiKey! }), tools, fixture, undefined, dir)
    : new SimulatedAgent(fixture);

  // Simulado: debe pasar todo (es determinista). Real: el modelo varía; umbral por defecto 85%.
  const min = Number(flag('--min') ?? (wantsReal ? '0.85' : '1'));
  const report = await runEvals(cases, agent, flag('--filter') ?? undefined);
  console.log(formatReport(report));
  if (report.total === 0) {
    console.error('Ningún caso coincide con el filtro.');
    process.exit(2);
  }
  if (report.passed / report.total < min) process.exit(1);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'error desconocido');
  process.exit(2);
});
