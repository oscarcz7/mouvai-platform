import { describe, expect, it } from 'vitest';
import { assertDocumentFile, assertProofFile, assertProofSize, detectKind } from './upload-validation.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);

describe('validación de archivos (S6)', () => {
  it('detecta firmas reales', () => {
    expect(detectKind(JPEG)).toBe('jpeg');
    expect(detectKind(PNG)).toBe('png');
    expect(detectKind(WEBP)).toBe('webp');
    expect(detectKind(PDF)).toBe('pdf');
    expect(detectKind(ZIP)).toBe('zip');
    expect(detectKind(Buffer.from('hola mundo'))).toBe('text');
    expect(detectKind(Buffer.from([1, 2, 0, 3]))).toBeNull();
  });

  it('comprobante: acepta jpeg/png/webp/pdf coherentes', () => {
    expect(assertProofFile(JPEG, 'image/jpeg')).toBe('image/jpeg');
    expect(assertProofFile(PNG, 'IMAGE/PNG')).toBe('image/png');
    expect(assertProofFile(WEBP, 'image/webp')).toBe('image/webp');
    expect(assertProofFile(PDF, 'application/pdf')).toBe('application/pdf');
  });

  it('comprobante: rechaza tipos fuera de lista, SVG, HTML y contenido falso', () => {
    expect(() => assertProofFile(JPEG, 'image/svg+xml')).toThrow(/JPG, PNG, WEBP o PDF/);
    expect(() => assertProofFile(JPEG, 'image/gif')).toThrow();
    expect(() => assertProofFile(Buffer.from('<html><script>'), 'image/jpeg')).toThrow(/no coincide/);
    expect(() => assertProofFile(PNG, 'image/jpeg')).toThrow(/no coincide/);
    expect(() => assertProofFile(JPEG, undefined)).toThrow();
  });

  it('comprobante: rechaza vacío y > 6 MB con 413', () => {
    expect(() => assertProofSize(Buffer.alloc(0))).toThrow();
    expect(() => assertProofSize(Buffer.alloc(6 * 1024 * 1024 + 1))).toThrow(/6 MB/);
    expect(() => assertProofSize(Buffer.alloc(10))).not.toThrow();
  });

  it('documentos: acepta y normaliza el MIME según extensión y firma', () => {
    expect(assertDocumentFile('a.pdf', 'application/pdf', PDF)).toBe('application/pdf');
    expect(assertDocumentFile('a.md', 'application/octet-stream', Buffer.from('# hola'))).toBe('text/markdown');
    expect(assertDocumentFile('a.docx', 'application/octet-stream', ZIP)).toContain('wordprocessingml');
  });

  it('documentos: rechaza extensión, MIME o contenido no permitidos', () => {
    expect(() => assertDocumentFile('a.exe', 'application/pdf', PDF)).toThrow();
    expect(() => assertDocumentFile('a.pdf', 'text/html', PDF)).toThrow();
    expect(() => assertDocumentFile('a.pdf', 'application/pdf', Buffer.from('<html>'))).toThrow(/extensión/);
    expect(() => assertDocumentFile('a.txt', 'text/plain', ZIP)).toThrow();
  });
});
