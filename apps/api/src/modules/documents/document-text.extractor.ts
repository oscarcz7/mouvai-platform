import { resolveExtractModel } from '../messaging/ai-models.js';
import Anthropic from '@anthropic-ai/sdk';
import { inflateRawSync, inflateSync } from 'node:zlib';

const MAX_EXTRACTED_CHARS = 300_000;

/**
 * Minimal pure-Node ZIP reader that extracts `word/document.xml` from a .docx buffer
 * and converts Word XML paragraphs to clean UTF-8 text without external npm dependencies.
 */
export function extractTextFromDocx(buffer: Buffer): string {
  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return '';

  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);

  let offset = cdOffset;
  for (let idx = 0; idx < cdEntries && offset + 46 <= buffer.length; idx++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (name !== 'word/document.xml') continue;
    if (localHeaderOffset + 30 > buffer.length) break;
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const xmlBuf = method === 0 ? compressed : method === 8 ? inflateRawSync(compressed) : null;
    if (!xmlBuf) return '';

    const xml = xmlBuf.toString('utf8');
    return xml
      .replace(/<w:p[^>]*>/g, '\n\n')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<w:tab[^>]*\/>/g, '\t')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_EXTRACTED_CHARS);
  }
  return '';
}

function unescapePdfString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

function extractPdfOperators(content: string): string[] {
  const parts: string[] = [];
  // Match [...] TJ and (...) Tj in document order so reading order is preserved.
  const opRe = /\[([^\]]+)\]\s*TJ|\(([^)\\]*(?:\\.[^)\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(content)) !== null) {
    if (m[1] !== undefined) {
      const segs: string[] = [];
      const litRe = /\(([^)\\]*(?:\\.[^)\\]*)*)\)/g;
      let lm: RegExpExecArray | null;
      while ((lm = litRe.exec(m[1])) !== null) {
        segs.push(unescapePdfString(lm[1]!));
      }
      if (segs.length > 0) parts.push(segs.join(''));
    } else if (m[2] !== undefined) {
      parts.push(unescapePdfString(m[2]));
    }
  }
  return parts;
}

/**
 * Lightweight zero-dependency fallback PDF text extractor for uncompressed & FlateDecode streams.
 * When ANTHROPIC_API_KEY is available, `extractDocumentText` prefers Claude's native PDF reader.
 */
export function extractTextFromPdfLocal(buffer: Buffer): string {
  const latin = buffer.toString('latin1');
  const pieces: string[] = [];

  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(latin)) !== null) {
    const rawStream = Buffer.from(match[1]!, 'latin1');
    let decoded: string | null = null;
    try {
      decoded = inflateSync(rawStream).toString('latin1');
    } catch {
      decoded = match[1]!;
    }
    if (decoded && (decoded.includes('Tj') || decoded.includes('TJ'))) {
      pieces.push(...extractPdfOperators(decoded));
    }
  }

  if (pieces.length === 0) {
    pieces.push(...extractPdfOperators(latin));
  }

  return pieces
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_EXTRACTED_CHARS);
}

async function extractPdfWithClaude(buffer: Buffer): Promise<string | null> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) return null;
  try {
    const client = new Anthropic({ apiKey });
    const model = resolveExtractModel();
    const response = await client.messages.create({
      model,
      max_tokens: 8192,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: buffer.toString('base64'),
              },
            } as unknown as Anthropic.TextBlockParam,
            {
              type: 'text',
              text: 'Transcribe el contenido completo de este documento del edificio a Markdown limpio (conservando títulos, secciones, horarios, tablas y montos exactamente como aparecen). No agregues comentarios ni resúmenes.',
            },
          ],
        },
      ],
    });
    const text = response.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n')
      .trim();
    return text ? text.slice(0, MAX_EXTRACTED_CHARS) : null;
  } catch {
    return null;
  }
}

export async function extractDocumentText(params: {
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  allowLlmPdf?: boolean;
}): Promise<string> {
  const lowerName = params.fileName.toLowerCase();
  const mime = params.mimeType.toLowerCase();

  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.csv') ||
    lowerName.endsWith('.json')
  ) {
    return params.bytes.toString('utf8').trim().slice(0, MAX_EXTRACTED_CHARS);
  }

  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    lowerName.endsWith('.docx')
  ) {
    return extractTextFromDocx(params.bytes);
  }

  if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    if (params.allowLlmPdf !== false && process.env['ANTHROPIC_API_KEY']) {
      const viaClaude = await extractPdfWithClaude(params.bytes);
      if (viaClaude) return viaClaude;
    }
    return extractTextFromPdfLocal(params.bytes);
  }

  return '';
}
