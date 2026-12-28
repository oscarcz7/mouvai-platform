import { DomainError } from '@mouvai/domain';

/** Tipos de archivo permitidos y verificación de firma ("magic bytes") real del contenido. */
export type DetectedKind = 'jpeg' | 'png' | 'webp' | 'pdf' | 'zip' | 'text';

export const PROOF_MIME_WHITELIST = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

export function detectKind(bytes: Buffer): DetectedKind | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  // El PDF puede tener hasta 1024 bytes de basura antes de la cabecera.
  if (bytes.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return 'zip';
  }
  const sample = bytes.subarray(0, 4096);
  if (sample.length > 0 && !sample.includes(0)) return 'text';
  return null;
}

const KIND_TO_MIME: Record<'jpeg' | 'png' | 'webp' | 'pdf', string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/**
 * Valida un comprobante de pago: tipo declarado en lista blanca y firma real coincidente.
 * Devuelve el MIME canónico (derivado del contenido, no del cliente).
 */
export function assertProofFile(bytes: Buffer, declaredMime: string | undefined): string {
  const declared = (declaredMime ?? '').trim().toLowerCase();
  if (!(PROOF_MIME_WHITELIST as readonly string[]).includes(declared)) {
    throw new DomainError(
      'INVALID_PROOF_FILE_TYPE',
      'Solo se admiten comprobantes en JPG, PNG, WEBP o PDF.',
      422,
    );
  }
  const kind = detectKind(bytes);
  if (!kind || kind === 'zip' || kind === 'text' || KIND_TO_MIME[kind] !== declared) {
    throw new DomainError(
      'INVALID_PROOF_FILE_CONTENT',
      'El contenido del archivo no coincide con su tipo. Sube una imagen o PDF válido.',
      422,
    );
  }
  return declared;
}

export const MAX_PROOF_BYTES = 6 * 1024 * 1024;

export function assertProofSize(bytes: Buffer): void {
  if (bytes.length === 0) {
    throw new DomainError('EMPTY_PROOF_FILE', 'El archivo del comprobante está vacío.', 422);
  }
  if (bytes.length > MAX_PROOF_BYTES) {
    throw new DomainError('PROOF_FILE_TOO_LARGE', 'El comprobante supera el límite de 6 MB.', 413);
  }
}

const DOC_BY_EXT: Record<string, { mime: string; kinds: DetectedKind[] }> = {
  '.pdf': { mime: 'application/pdf', kinds: ['pdf'] },
  '.docx': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kinds: ['zip'],
  },
  '.md': { mime: 'text/markdown', kinds: ['text'] },
  '.txt': { mime: 'text/plain', kinds: ['text'] },
  '.csv': { mime: 'text/csv', kinds: ['text'] },
  '.json': { mime: 'application/json', kinds: ['text'] },
};

const DOC_MIME_WHITELIST = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/markdown',
  'text/x-markdown',
  'text/plain',
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/json',
  'application/octet-stream',
]);

/** Valida un documento del repositorio y devuelve el MIME canónico según extensión y firma. */
export function assertDocumentFile(fileName: string, declaredMime: string, bytes: Buffer): string {
  const lower = fileName.trim().toLowerCase();
  const ext = Object.keys(DOC_BY_EXT).find((e) => lower.endsWith(e));
  if (!ext) {
    throw new DomainError(
      'UNSUPPORTED_DOCUMENT_TYPE',
      'Formato no soportado. Usa PDF, DOCX, Markdown (.md), texto (.txt), CSV o JSON.',
      422,
    );
  }
  const mime = declaredMime.trim().toLowerCase().split(';')[0]!.trim();
  if (!DOC_MIME_WHITELIST.has(mime)) {
    throw new DomainError('UNSUPPORTED_DOCUMENT_TYPE', 'El tipo de archivo declarado no está permitido.', 422);
  }
  const spec = DOC_BY_EXT[ext]!;
  const kind = detectKind(bytes);
  if (!kind || !spec.kinds.includes(kind)) {
    throw new DomainError(
      'INVALID_DOCUMENT_CONTENT',
      'El contenido del archivo no corresponde a su extensión.',
      422,
    );
  }
  return spec.mime;
}
