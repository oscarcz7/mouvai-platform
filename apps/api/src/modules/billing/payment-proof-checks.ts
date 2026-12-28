import { DomainError } from '@mouvai/domain';
import { dayKeyInZone } from '../../common/time/zoned-time.js';

/** WS2/F5: bounds for a payment proof (cents / days). */
export const PROOF_MAX_AMOUNT_CENTS = 10_000_000; // USD 100,000
export const PROOF_MAX_AGE_DAYS = 180;
export const PROOF_MAX_FUTURE_MS = 24 * 3_600_000;

/** Validation error codes the WhatsApp bot answers with "send another photo". */
export const PROOF_READ_ERROR_CODES = new Set([
  'INVALID_AMOUNT',
  'INVALID_TRANSFER_DATE',
  'INVALID_REFERENCE',
  'INVALID_PROOF_FILE_TYPE',
  'INVALID_PROOF_FILE_CONTENT',
  'PROOF_FILE_TOO_LARGE',
]);

/** F3: uppercase, alphanumeric only, no leading zeros. */
export function normalizeReference(reference: string): string {
  return reference
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^0+/, '');
}

/** F5: strict calendar check of a parsed date string (rejects 2026-02-31 style overflows). */
function parseTransferDate(raw: string): Date | null {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (m) {
    const check = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (check.getUTCMonth() !== Number(m[2]) - 1 || check.getUTCDate() !== Number(m[3])) return null;
  }
  return d;
}

/** F5: validates amount, date and reference; returns the parsed date. Always DomainError 422. */
export function validateProofFields(
  input: { amountCents: number; transferDate: string; reference: string },
  now: Date,
): { transferDate: Date; reference: string } {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new DomainError('INVALID_AMOUNT', 'El monto del comprobante debe ser mayor a 0.', 422);
  }
  if (input.amountCents > PROOF_MAX_AMOUNT_CENTS) {
    throw new DomainError('INVALID_AMOUNT', 'El monto del comprobante excede el máximo permitido.', 422);
  }
  const transferDate = typeof input.transferDate === 'string' ? parseTransferDate(input.transferDate) : null;
  if (!transferDate) {
    throw new DomainError('INVALID_TRANSFER_DATE', 'La fecha de la transferencia no es válida.', 422);
  }
  if (transferDate.getTime() > now.getTime() + PROOF_MAX_FUTURE_MS) {
    throw new DomainError('INVALID_TRANSFER_DATE', 'La fecha de la transferencia está en el futuro.', 422);
  }
  if (transferDate.getTime() < now.getTime() - PROOF_MAX_AGE_DAYS * 86_400_000) {
    throw new DomainError(
      'INVALID_TRANSFER_DATE',
      `La fecha de la transferencia es muy antigua (máximo ${PROOF_MAX_AGE_DAYS} días).`,
      422,
    );
  }
  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  if (reference.length > 100 || normalizeReference(reference).length < 3) {
    throw new DomainError('INVALID_REFERENCE', 'La referencia del comprobante no es válida.', 422);
  }
  return { transferDate, reference };
}

/** F3: true when two proofs are the same transfer (normalized reference, amount, building day). */
export function isSameTransfer(
  a: { reference: string; amountCents: number; transferDate: Date },
  b: { reference: string; amountCents: number; transferDate: Date },
  timeZone: string,
): boolean {
  return (
    a.amountCents === b.amountCents &&
    normalizeReference(a.reference) === normalizeReference(b.reference) &&
    dayKeyInZone(a.transferDate, timeZone) === dayKeyInZone(b.transferDate, timeZone)
  );
}

export type RecipientCheck = 'OK' | 'MISMATCH' | 'UNVERIFIED' | 'NOT_CONFIGURED';

const digits = (s: string) => s.replace(/\D/g, '');
const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);

/**
 * F4: compares the account/beneficiary read from the proof with `tenant.bankAccounts`.
 * Masked accounts ("****3456") match by their visible trailing digits (at least 3).
 * No configured accounts -> NOT_CONFIGURED; nothing read from the proof -> UNVERIFIED.
 */
export function checkRecipient(
  bankAccounts: unknown,
  read: { recipientAccount?: string | null; recipientName?: string | null },
): RecipientCheck {
  const accounts = Array.isArray(bankAccounts)
    ? (bankAccounts as Array<Record<string, unknown>>).filter((a) => a && typeof a === 'object')
    : [];
  if (accounts.length === 0) return 'NOT_CONFIGURED';
  const readDigits = digits(read.recipientAccount ?? '');
  const readWords = words(read.recipientName ?? '');
  if (readDigits.length < 3 && readWords.length === 0) return 'UNVERIFIED';

  for (const acc of accounts) {
    const accDigits = digits(String(acc['account'] ?? acc['accountNumber'] ?? ''));
    if (readDigits.length >= 3 && accDigits.length >= 3) {
      if (accDigits === readDigits) return 'OK';
      if (accDigits.endsWith(readDigits) || readDigits.endsWith(accDigits)) return 'OK';
    }
    const holder = words(String(acc['holder'] ?? acc['beneficiary'] ?? acc['name'] ?? ''));
    if (readWords.length > 0 && holder.length > 0) {
      const shared = readWords.filter((w) => holder.includes(w)).length;
      if (shared >= Math.min(2, holder.length) && readDigits.length < 3) return 'OK';
    }
  }
  return 'MISMATCH';
}

/** F1: manual ledger entries cannot impersonate system-owned references. */
export const RESERVED_REFERENCE_PREFIXES = ['RESERVATION:', 'MONTHLY_FEE:', 'MONTHLY_FEE_VOID:', 'UNDECLARED_GUEST:'];

export function assertManualLedgerEntry(
  input: { type: string; amountCents: number; description: string; reference?: string },
  actor: { role?: string },
  limits: { adjustmentMaxCents: number },
): void {
  const ref = (input.reference ?? '').trim().toUpperCase();
  if (ref && RESERVED_REFERENCE_PREFIXES.some((p) => ref.startsWith(p))) {
    throw new DomainError(
      'RESERVED_REFERENCE',
      'La referencia usa un prefijo reservado del sistema (RESERVATION:, MONTHLY_FEE:).',
      422,
    );
  }
  const privileged = actor.role === 'SUPERADMIN' || actor.role === 'ACCOUNTANT';
  if (input.type === 'PAYMENT') {
    if (!privileged) {
      throw new DomainError('LEDGER_ROLE_FORBIDDEN', 'Solo contabilidad puede registrar un pago manual.', 403);
    }
  }
  if (input.type === 'ADJUSTMENT') {
    if (!privileged) {
      throw new DomainError('LEDGER_ROLE_FORBIDDEN', 'Solo contabilidad puede registrar un ajuste manual.', 403);
    }
    if (input.description.trim().length < 10) {
      throw new DomainError(
        'ADJUSTMENT_REASON_REQUIRED',
        'Un ajuste requiere un motivo de al menos 10 caracteres.',
        422,
      );
    }
    if (actor.role !== 'SUPERADMIN' && Math.abs(input.amountCents) > limits.adjustmentMaxCents) {
      throw new DomainError(
        'ADJUSTMENT_OVER_LIMIT',
        `El ajuste excede el tope permitido (${limits.adjustmentMaxCents} centavos). Pide a un SuperAdmin.`,
        403,
      );
    }
  }
}
