/**
 * WS6/A3: IDs de modelo por entorno con valores por defecto vigentes (alias sin fecha, que Anthropic
 * resuelve a la última revisión). Cada tarea tiene su variable para poder subir o bajar de modelo sin código:
 * - `WA_AGENT_MODEL`: conversación de WhatsApp (barato y rápido).
 * - `WA_EXTRACT_MODEL`: extracción estructurada (comprobantes, PDFs, configuración de onboarding).
 */
export const DEFAULT_AGENT_MODEL = 'claude-haiku-4-5';
export const DEFAULT_EXTRACT_MODEL = 'claude-sonnet-4-5';

function clean(value: string | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

export function resolveAgentModel(env: NodeJS.ProcessEnv = process.env): string {
  return clean(env['WA_AGENT_MODEL']) ?? DEFAULT_AGENT_MODEL;
}

export function resolveExtractModel(env: NodeJS.ProcessEnv = process.env): string {
  return clean(env['WA_EXTRACT_MODEL']) ?? DEFAULT_EXTRACT_MODEL;
}
