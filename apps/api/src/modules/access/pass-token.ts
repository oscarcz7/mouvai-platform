import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export interface PassTokenPayload {
  /** Credential ID (UUID) */
  cid: string;
  /** Tenant ID (UUID) */
  tid: string;
  /** Expiration unix timestamp in seconds (matches credential validTo + small grace) */
  exp: number;
}

export interface VisitPassTokenPayload {
  kind: 'VISIT';
  /** Visit ID (UUID) */
  vid: string;
  /** Tenant ID (UUID) */
  tid: string;
  /** Expiration unix timestamp in seconds */
  exp: number;
}

export type ParsedQrPayload =
  | { kind: 'VISIT_TOKEN'; token: string }
  | { kind: 'RESERVATION_TOKEN'; token: string }
  | { kind: 'CREDENTIAL_CODE'; code: string };

export const VISIT_QR_PREFIX = 'MVISIT:';

export function getPublicWebUrl(): string {
  return (process.env['PUBLIC_WEB_URL'] || 'http://localhost:3000').replace(/\/+$/, '');
}

export function encodeVisitQrPayload(token: string): string {
  return `${VISIT_QR_PREFIX}${token}`;
}

export function buildVisitPassUrl(token: string): string {
  return `${getPublicWebUrl()}/passes/visit/${encodeURIComponent(token)}`;
}

function getSigningSecret(): string {
  return (
    process.env['PASS_SIGNING_SECRET'] ||
    process.env['JWT_SECRET'] ||
    'dev-mouvai-pass-signing-secret-change-me'
  );
}

/**
 * Generates an employeeNo with the configured system prefix (default "NX") so our
 * credentials never collide with pre-existing EM 125 kHz resident tags on Hikvision readers.
 */
export function generateEmployeeNo(prefix?: string): string {
  const cleanPrefix = (prefix ?? process.env['HIKVISION_EMPLOYEE_PREFIX'] ?? 'NX')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 6);
  const bytes = randomBytes(5);
  const num = bytes.readUIntBE(0, 5); // 40-bit unsigned random integer
  const suffix = num.toString(36).toUpperCase().padStart(8, '0').slice(0, 8);
  return `${cleanPrefix || 'NX'}${suffix}`;
}

/**
 * Generates a cryptographically random numeric cardNo for QR scanning on Hikvision terminals.
 * Avoids leading zero so firmwares that parse cardNo as uint64 match the exact string.
 */
export function generateNumericCardCode(digits?: number): string {
  const targetDigits = Math.min(
    20,
    Math.max(8, digits ?? Number(process.env['HIKVISION_CARD_DIGITS'] ?? 10)),
  );
  let code = String(randomInt(1, 10)); // first digit 1..9
  for (let i = 1; i < targetDigits; i++) {
    code += String(randomInt(0, 10));
  }
  return code;
}

export function signPassToken(payload: PassTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getSigningSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = createHmac('sha256', getSigningSecret()).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function verifyPassToken(
  token: string,
  nowMs: number = Date.now(),
  options?: { allowExpired?: boolean },
): PassTokenPayload | null {
  const parsed = verifySignedPayload(token);
  if (!parsed) return null;
  if (
    typeof parsed['cid'] !== 'string' ||
    typeof parsed['tid'] !== 'string' ||
    typeof parsed['exp'] !== 'number'
  ) {
    return null;
  }
  if (!options?.allowExpired && parsed['exp'] < Math.floor(nowMs / 1000)) {
    return null;
  }
  return { cid: parsed['cid'], tid: parsed['tid'], exp: parsed['exp'] };
}

export function signVisitPassToken(payload: Omit<VisitPassTokenPayload, 'kind'>): string {
  const full: VisitPassTokenPayload = { kind: 'VISIT', ...payload };
  const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getSigningSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyVisitPassToken(
  token: string,
  nowMs: number = Date.now(),
  options?: { allowExpired?: boolean },
): VisitPassTokenPayload | null {
  const parsed = verifySignedPayload(token);
  if (!parsed) return null;
  if (
    parsed['kind'] !== 'VISIT' ||
    typeof parsed['vid'] !== 'string' ||
    typeof parsed['tid'] !== 'string' ||
    typeof parsed['exp'] !== 'number'
  ) {
    return null;
  }
  if (!options?.allowExpired && parsed['exp'] < Math.floor(nowMs / 1000)) {
    return null;
  }
  return { kind: 'VISIT', vid: parsed['vid'], tid: parsed['tid'], exp: parsed['exp'] };
}

/**
 * Normalizes any QR content scanned by Garita:
 * - Visit QR payload ("MVISIT:<token>")
 * - Visit pass URL (".../passes/visit/<token>")
 * - Reservation pass URL (".../passes/<token>")
 * - Reservation credential numeric card code or employeeNo
 */
export function parseScannedQrPayload(raw: string): ParsedQrPayload {
  const trimmed = raw.trim();
  if (trimmed.toUpperCase().startsWith(VISIT_QR_PREFIX)) {
    return { kind: 'VISIT_TOKEN', token: trimmed.slice(VISIT_QR_PREFIX.length).trim() };
  }
  const visitUrlMatch = trimmed.match(/\/passes\/visit\/([^/?#\s]+)/i);
  if (visitUrlMatch?.[1]) {
    try {
      return { kind: 'VISIT_TOKEN', token: decodeURIComponent(visitUrlMatch[1]) };
    } catch {
      return { kind: 'VISIT_TOKEN', token: visitUrlMatch[1] };
    }
  }
  const resUrlMatch = trimmed.match(/\/passes\/([^/?#\s]+)/i);
  if (resUrlMatch?.[1]) {
    try {
      return { kind: 'RESERVATION_TOKEN', token: decodeURIComponent(resUrlMatch[1]) };
    } catch {
      return { kind: 'RESERVATION_TOKEN', token: resUrlMatch[1] };
    }
  }
  // If someone pasted a raw signed visit token directly
  if (trimmed.includes('.') && verifyVisitPassToken(trimmed, Date.now(), { allowExpired: true })) {
    return { kind: 'VISIT_TOKEN', token: trimmed };
  }
  if (trimmed.includes('.') && verifyPassToken(trimmed, Date.now(), { allowExpired: true })) {
    return { kind: 'RESERVATION_TOKEN', token: trimmed };
  }
  return { kind: 'CREDENTIAL_CODE', code: trimmed };
}
