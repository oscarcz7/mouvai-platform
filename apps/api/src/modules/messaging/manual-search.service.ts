import { Inject, Injectable } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';

export interface ManualChunkInput {
  sectionTitle: string;
  content: string;
}

export interface ManualSearchHit {
  documentName: string;
  sectionTitle: string;
  content: string;
}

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
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async search(tenantId: string, query: string, limit = 3): Promise<ManualSearchHit[]> {
    const clean = query.trim();
    if (!clean) return [];
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    try {
      return await this.prisma.withTenant(ctx, (tx) =>
        tx.$queryRaw<ManualSearchHit[]>`
          SELECT document_name AS "documentName", section_title AS "sectionTitle", content
          FROM tenant_manual_chunks
          WHERE tsv @@ plainto_tsquery('spanish', ${clean})
          ORDER BY ts_rank(tsv, plainto_tsquery('spanish', ${clean})) DESC
          LIMIT ${Math.min(Math.max(limit, 1), 5)}
        `,
      );
    } catch {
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
