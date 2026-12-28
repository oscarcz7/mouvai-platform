import { extractSearchTerms, formatManualEvidence, type EvidenceHit } from '../modules/messaging/manual-evidence.js';
import { fold } from './assertions.js';
import type { ManualFixtureChunk } from './cases.js';
import type { EvalCase } from './types.js';

export interface SimToolResult {
  code?: string;
  text: string;
}

/** Tarifas de limpieza de referencia para las evals (centavos), por área. Solo para el modo simulado. */
const CLEANING_FEE_CENTS: Record<string, number> = { GYM: 500, BBQ: 3000, LOUNGE: 2000, POOL: 500 };

export function formatUsd(cents: number): string {
  return `USD ${(cents / 100).toFixed(2).replace('.', ',')}`;
}

/** Búsqueda en memoria sobre el manual de pruebas: cuenta términos coincidentes (prefijo, sin acentos). */
export function searchFixture(query: string, fixture: ManualFixtureChunk[], limit = 3): EvidenceHit[] {
  const terms = extractSearchTerms(query);
  return fixture
    .map((c) => {
      const haystack = fold(`${c.sectionTitle} ${c.content}`);
      const score = terms.filter((t) => haystack.includes(t.length > 5 ? t.slice(0, t.length - 1) : t)).length;
      return { ...c, score };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function runSimTool(
  name: string,
  args: Record<string, unknown>,
  testCase: EvalCase,
  fixture: ManualFixtureChunk[],
): SimToolResult {
  const role = typeof testCase.context['role'] === 'string' ? (testCase.context['role'] as string) : null;
  switch (name) {
    case 'simulate_reservation': {
      if (role === 'AIRBNB_GUEST') {
        return { code: 'ROLE_NOT_ALLOWED', text: 'ROLE_NOT_ALLOWED: tu tipo de ocupación no puede reservar esta área.' };
      }
      const amenities = Array.isArray(args['amenities']) ? (args['amenities'] as string[]) : [];
      const fee = amenities.reduce((sum, a) => sum + (CLEANING_FEE_CENTS[a] ?? 0), 0);
      return { code: 'OK', text: `Vista previa válida. Cargo de limpieza ${formatUsd(fee)}. Requiere confirmación del residente.` };
    }
    case 'search_manual': {
      const hits = searchFixture(String(args['query'] ?? ''), fixture);
      return { code: hits.length > 0 ? 'OK' : 'NO_EVIDENCE', text: formatManualEvidence(hits).text };
    }
    case 'find_open_tickets': {
      const open = testCase.context['open_ticket'] as { category?: string; location?: string } | undefined;
      return open
        ? { code: 'OK', text: `Hay un ticket abierto: ${open.category ?? 'incidencia'} en ${open.location ?? 'el edificio'}.` }
        : { code: 'NONE', text: 'No hay tickets abiertos relacionados.' };
    }
    default:
      return { code: 'OK', text: 'OK' };
  }
}
