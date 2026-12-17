import { createHmac, timingSafeEqual } from 'node:crypto';

const DEFAULT_TTL_SECONDS = 300; // 5 minutes (Constitution VIII: short-lived signed URL)

export interface DocumentDownloadPayload {
  tenantId: string;
  documentId: string;
  exp: number;
}

function getSigningSecret(): string {
  return (
    process.env['DOCUMENT_DOWNLOAD_SECRET'] ||
    process.env['JWT_ACCESS_SECRET'] ||
    'dev-document-download-secret'
  );
}

export function signDocumentDownloadToken(
  tenantId: string,
  documentId: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  nowMs: number = Date.now(),
): { token: string; expiresAt: string } {
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ tenantId, documentId, exp })).toString('base64url');
  const sig = createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  return {
    token: `${payload}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifyDocumentDownloadToken(
  token: string,
  nowMs: number = Date.now(),
): DocumentDownloadPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<DocumentDownloadPayload>;
    if (
      typeof parsed.tenantId !== 'string' ||
      typeof parsed.documentId !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(nowMs / 1000)) return null;
    return { tenantId: parsed.tenantId, documentId: parsed.documentId, exp: parsed.exp };
  } catch {
    return null;
  }
}
