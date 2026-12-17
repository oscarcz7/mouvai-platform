import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  signDocumentDownloadToken,
  verifyDocumentDownloadToken,
} from './document-download-token.js';
import {
  extractDocumentText,
  extractTextFromDocx,
  extractTextFromPdfLocal,
} from './document-text.extractor.js';

/** Builds a minimal valid single-file ZIP archive (sufficient to unit test .docx extraction). */
function buildMiniZip(entryName: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const compressed = deflateRawSync(content);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(content.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);

  const localPart = Buffer.concat([localHeader, nameBuf, compressed]);

  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(content.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42); // localHeaderOffset

  const cdPart = Buffer.concat([cdHeader, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);

  return Buffer.concat([localPart, cdPart, eocd]);
}

describe('document text extraction & signed download tokens (Spec 013)', () => {
  it('extracts UTF-8 markdown and plain text directly', async () => {
    const text = await extractDocumentText({
      fileName: 'manual.md',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# Reglamento\n\nHorario del gimnasio: 06:00 a 22:00.', 'utf8'),
      allowLlmPdf: false,
    });
    expect(text).toContain('# Reglamento');
    expect(text).toContain('06:00 a 22:00');
  });

  it('extracts paragraphs from a .docx ZIP archive', () => {
    const xml = Buffer.from(
      '<w:document><w:body><w:p><w:r><w:t>Reglamento Interno</w:t></w:r></w:p><w:p><w:r><w:t>Mascotas con correa.</w:t></w:r></w:p></w:body></w:document>',
      'utf8',
    );
    const docx = buildMiniZip('word/document.xml', xml);
    const extracted = extractTextFromDocx(docx);
    expect(extracted).toContain('Reglamento Interno');
    expect(extracted).toContain('Mascotas con correa.');
  });

  it('extracts text operators from local PDF streams', () => {
    const fakePdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Length 40 >>\nstream\nBT (Gimnasio abierto de 06:00 a 22:00) Tj ET\nendstream\nendobj',
      'latin1',
    );
    const extracted = extractTextFromPdfLocal(fakePdf);
    expect(extracted).toContain('Gimnasio abierto de 06:00 a 22:00');
  });

  it('signs and verifies short-lived download tokens and rejects expired or tampered tokens', () => {
    const now = 1_700_000_000_000;
    const { token } = signDocumentDownloadToken('tenant-1', 'doc-9', 60, now);
    expect(verifyDocumentDownloadToken(token, now + 30_000)).toEqual({
      tenantId: 'tenant-1',
      documentId: 'doc-9',
      exp: Math.floor(now / 1000) + 60,
    });
    expect(verifyDocumentDownloadToken(token, now + 61_000)).toBeNull();
    expect(verifyDocumentDownloadToken(`${token}tamper`, now + 10_000)).toBeNull();
  });
});
