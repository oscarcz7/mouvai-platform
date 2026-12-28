import { Inject, Injectable, Logger } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { buildOrTsQuery } from './manual-evidence.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';

export interface ManualChunkInput {
  sectionTitle: string;
  content: string;
}

export interface ManualSearchHit {
  documentName: string;
  sectionTitle: string;
  content: string;
  /** WS6/A2: relevancia y etapa que lo encontró (opcionales por compatibilidad con fakes). */
  score?: number;
  matchedBy?: 'fts' | 'or' | 'trgm';
}

/** Umbrales de relevancia: por debajo de esto es mejor decir "no sé" que citar ruido. */
export const MIN_OR_RANK = 0.02;
export const MIN_TRIGRAM_SIMILARITY = 0.45;

/**
 * Splits a markdown or plain-text manual into ~350-word chunks grouped by headings.
 * Keeps each chunk concise so top-3 search hits stay around ~400 tokens.
 */
export function chunkManualText(raw: string, maxWords = 320): ManualChunkInput[] {
  const lines = raw.split(/\r?\n/);
  const sections: Array<{ title: string; paragraphs: string[] }> = [];
  let currentTitle = 'General';
  let currentBuf: string[] = [];

  const flushParagraph = () => {
    const text = currentBuf.join(' ').trim();
    currentBuf = [];
    if (!text) return;
    let sec = sections[sections.length - 1];
    if (!sec || sec.title !== currentTitle) {
      sec = { title: currentTitle, paragraphs: [] };
      sections.push(sec);
    }
    sec.paragraphs.push(text);
  };

  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      flushParagraph();
      currentTitle = heading[1]!.trim();
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
    } else {
      currentBuf.push(line.trim());
    }
  }
  flushParagraph();

  const chunks: ManualChunkInput[] = [];
  for (const sec of sections) {
    let acc: string[] = [];
    let wordCount = 0;
    const expanded: string[] = [];
    for (const p of sec.paragraphs) {
      const pWords = p.split(/\s+/);
      if (pWords.length <= maxWords) {
        expanded.push(p);
      } else {
        for (let i = 0; i < pWords.length; i += maxWords) {
          expanded.push(pWords.slice(i, i + maxWords).join(' '));
        }
      }
    }
    for (const p of expanded) {
      const words = p.split(/\s+/).length;
      if (wordCount > 0 && wordCount + words > maxWords) {
        chunks.push({ sectionTitle: sec.title, content: acc.join('\n\n') });
        acc = [p];
        wordCount = words;
      } else {
        acc.push(p);
        wordCount += words;
      }
    }
    if (acc.length > 0) {
      chunks.push({ sectionTitle: sec.title, content: acc.join('\n\n') });
    }
  }
  return chunks;
}

/**
 * Zero-cost RAG over building manuals & bylaws using PostgreSQL Spanish Full-Text Search
 * (`tsvector` + GIN index). Requires no external embeddings API or vector database.
 */
@Injectable()
export class ManualSearchService {
  private readonly logger = new Logger(ManualSearchService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * WS6/A2: tres etapas, de la más precisa a la más tolerante. (1) `websearch_to_tsquery` (AND, frases);
   * (2) OR de los términos útiles con `ts_rank`; (3) similitud por trigramas (errores de tipeo, requiere
   * `pg_trgm`; si falta la extensión se omite). Sin evidencia suficiente devuelve [] y el agente dice "no sé".
   */
  async search(tenantId: string, query: string, limit = 3): Promise<ManualSearchHit[]> {
    const clean = query.trim().slice(0, 300);
    if (!clean) return [];
    const max = Math.min(Math.max(limit, 1), 5);
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    try {
      const strict = await this.prisma.withTenant(ctx, (tx) =>
        tx.$queryRaw<ManualSearchHit[]>`
          SELECT document_name AS "documentName", section_title AS "sectionTitle", content,
                 ts_rank(tsv, websearch_to_tsquery('spanish', ${clean}))::float8 AS score, 'fts' AS "matchedBy"
          FROM tenant_manual_chunks
          WHERE tsv @@ websearch_to_tsquery('spanish', ${clean})
          ORDER BY score DESC
          LIMIT ${max}
        `,
      );
      if (strict.length > 0) return strict;

      const orQuery = buildOrTsQuery(clean);
      if (orQuery) {
        const loose = await this.prisma.withTenant(ctx, (tx) =>
          tx.$queryRaw<ManualSearchHit[]>`
            SELECT document_name AS "documentName", section_title AS "sectionTitle", content,
                   ts_rank(tsv, to_tsquery('spanish', ${orQuery}))::float8 AS score, 'or' AS "matchedBy"
            FROM tenant_manual_chunks
            WHERE tsv @@ to_tsquery('spanish', ${orQuery})
              AND ts_rank(tsv, to_tsquery('spanish', ${orQuery})) >= ${MIN_OR_RANK}
            ORDER BY score DESC
            LIMIT ${max}
          `,
        );
        if (loose.length > 0) return loose;
      }
    } catch (err) {
      // Degrades to "no evidence found" (the agent then says it does not know); never silent.
      this.logger.warn(JSON.stringify({ event: 'wa.manual_search_failed', error: err instanceof Error ? err.name : 'unknown' }));
      return [];
    }
    return this.searchByTrigram(ctx, clean, max);
  }

  private async searchByTrigram(ctx: TenantContext, clean: string, max: number): Promise<ManualSearchHit[]> {
    try {
      return await this.prisma.withTenant(ctx, (tx) =>
        tx.$queryRaw<ManualSearchHit[]>`
          SELECT document_name AS "documentName", section_title AS "sectionTitle", content,
                 GREATEST(word_similarity(${clean}, content), similarity(section_title, ${clean}))::float8 AS score,
                 'trgm' AS "matchedBy"
          FROM tenant_manual_chunks
          WHERE GREATEST(word_similarity(${clean}, content), similarity(section_title, ${clean})) >= ${MIN_TRIGRAM_SIMILARITY}
          ORDER BY score DESC
          LIMIT ${max}
        `,
      );
    } catch (err) {
      // pg_trgm may be missing in some environments: FTS results are already exhausted, so answer "no evidence".
      this.logger.warn(JSON.stringify({ event: 'wa.manual_trgm_unavailable', error: err instanceof Error ? err.name : 'unknown' }));
      return [];
    }
  }

  async replaceDocument(tenantId: string, documentName: string, rawText: string): Promise<number> {
    const chunks = chunkManualText(rawText);
    const ctx: TenantContext = { tenantId, actorType: 'SYSTEM', actorId: 'manual-ingest', channel: 'SYSTEM' };
    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.tenantManualChunk.deleteMany({ where: { tenantId, documentName } });
      if (chunks.length > 0) {
        await tx.tenantManualChunk.createMany({
          data: chunks.map((c, idx) => ({
            id: generateUuidV7(),
            tenantId,
            documentName,
            sectionTitle: c.sectionTitle,
            chunkIndex: idx,
            content: c.content,
          })),
        });
      }
    });
    return chunks.length;
  }
}
