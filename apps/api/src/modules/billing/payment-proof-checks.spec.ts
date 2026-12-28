import { describe, expect, it } from 'vitest';
import {
  assertManualLedgerEntry,
  checkRecipient,
  isSameTransfer,
  normalizeReference,
  validateProofFields,
} from './payment-proof-checks.js';
import { assertMonthlyFeeWindow, summarizeCollectedBreakdown, summarizeMonthlyBalance } from './monthly-fees.js';

const TZ = 'America/Guayaquil';
const NOW = new Date('2026-12-10T15:00:00Z');
const ok = { amountCents: 1000, transferDate: '2026-12-09T12:00:00Z', reference: 'REF-123' };

describe('normalizeReference / isSameTransfer (F3)', () => {
  it('uppercases, strips symbols and leading zeros', () => {
    expect(normalizeReference(' 000-ab 12/3 ')).toBe('AB123');
    expect(normalizeReference('ref0012')).toBe('REF0012');
  });

  it('matches the same transfer written differently on the same building day', () => {
    const a = { reference: '00123456', amountCents: 500, transferDate: new Date('2026-12-09T23:30:00-05:00') };
    const b = { reference: '123456', amountCents: 500, transferDate: new Date('2026-12-09T08:00:00-05:00') };
    expect(isSameTransfer(a, b, TZ)).toBe(true);
  });

  it('does not match another day, amount or reference', () => {
    const a = { reference: 'ABC123', amountCents: 500, transferDate: new Date('2026-12-09T12:00:00-05:00') };
    expect(isSameTransfer(a, { ...a, transferDate: new Date('2026-12-10T12:00:00-05:00') }, TZ)).toBe(false);
    expect(isSameTransfer(a, { ...a, amountCents: 501 }, TZ)).toBe(false);
    expect(isSameTransfer(a, { ...a, reference: 'ABC124' }, TZ)).toBe(false);
  });
});

describe('validateProofFields (F5)', () => {
  it('accepts valid data and returns the parsed date', () => {
    expect(validateProofFields(ok, NOW).transferDate.toISOString()).toBe('2026-12-09T12:00:00.000Z');
  });

  it('rejects out-of-range amounts, impossible/future/old dates and junk references with 422', () => {
    const cases: Array<[Partial<typeof ok>, string]> = [
      [{ amountCents: 0 }, 'INVALID_AMOUNT'],
      [{ amountCents: 10_000_001 }, 'INVALID_AMOUNT'],
      [{ amountCents: 1.5 }, 'INVALID_AMOUNT'],
      [{ transferDate: 'ayer' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2026-02-31' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2027-01-30T00:00:00Z' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2025-01-01T00:00:00Z' }, 'INVALID_TRANSFER_DATE'],
      [{ reference: '--' }, 'INVALID_REFERENCE'],
      [{ reference: 'X'.repeat(101) }, 'INVALID_REFERENCE'],
    ];
    for (const [patch, code] of cases) {
      expect(() => validateProofFields({ ...ok, ...patch }, NOW)).toThrow(
        expect.objectContaining({ code, statusCode: 422 }),
      );
    }
  });
});

describe('checkRecipient (F4)', () => {
  const accounts = [{ bank: 'Pichincha', account: '2200123456', holder: 'Edificio Noah S.A.' }];

  it('matches full and masked account numbers and the holder name', () => {
    expect(checkRecipient(accounts, { recipientAccount: '2200123456' })).toBe('OK');
    expect(checkRecipient(accounts, { recipientAccount: '****3456' })).toBe('OK');
    expect(checkRecipient(accounts, { recipientName: 'EDIFICIO NOAH' })).toBe('OK');
  });

  it('flags a different account or name, and unreadable recipient', () => {
    expect(checkRecipient(accounts, { recipientAccount: '9999999999' })).toBe('MISMATCH');
    expect(checkRecipient(accounts, { recipientName: 'Juan Perez' })).toBe('MISMATCH');
    expect(checkRecipient(accounts, {})).toBe('UNVERIFIED');
  });

  it('does not flag when the building has no accounts configured', () => {
    expect(checkRecipient(null, { recipientAccount: '1234' })).toBe('NOT_CONFIGURED');
    expect(checkRecipient([], {})).toBe('NOT_CONFIGURED');
  });
});

describe('assertManualLedgerEntry (F1)', () => {
  const limits = { adjustmentMaxCents: 50_000 };
  const base = { type: 'ADJUSTMENT', amountCents: -1000, description: 'Corrección de cobro duplicado' };

  it('accepts a justified adjustment by accounting and a manual payment by accounting', () => {
    expect(() => assertManualLedgerEntry(base, { role: 'ACCOUNTANT' }, limits)).not.toThrow();
    expect(() =>
      assertManualLedgerEntry({ type: 'PAYMENT', amountCents: -500, description: 'x', reference: 'EFE-1' }, { role: 'SUPERADMIN' }, limits),
    ).not.toThrow();
  });

  it('rejects reserved references, case and spacing insensitive', () => {
    for (const reference of ['RESERVATION:abc', ' monthly_fee:2026-12:u'.replace('_fee', '_FEE'), 'MONTHLY_FEE:2026-12:u', 'MONTHLY_FEE_VOID:2026-12:u']) {
      expect(() => assertManualLedgerEntry({ ...base, reference }, { role: 'SUPERADMIN' }, limits)).toThrow(
        expect.objectContaining({ code: 'RESERVED_REFERENCE' }),
      );
    }
  });

  it('rejects PAYMENT/ADJUSTMENT from non-accounting roles', () => {
    expect(() => assertManualLedgerEntry(base, { role: 'ADMIN' }, limits)).toThrow(
      expect.objectContaining({ code: 'LEDGER_ROLE_FORBIDDEN' }),
    );
    expect(() =>
      assertManualLedgerEntry({ type: 'PAYMENT', amountCents: -5, description: 'x' }, { role: 'ADMIN' }, limits),
    ).toThrow(expect.objectContaining({ code: 'LEDGER_ROLE_FORBIDDEN' }));
    expect(() => assertManualLedgerEntry(base, {}, limits)).toThrow(expect.objectContaining({ code: 'LEDGER_ROLE_FORBIDDEN' }));
  });

  it('requires a reason and enforces the cap (SUPERADMIN exempt)', () => {
    expect(() => assertManualLedgerEntry({ ...base, description: 'ajuste' }, { role: 'ACCOUNTANT' }, limits)).toThrow(
      expect.objectContaining({ code: 'ADJUSTMENT_REASON_REQUIRED' }),
    );
    const big = { ...base, amountCents: -60_000 };
    expect(() => assertManualLedgerEntry(big, { role: 'ACCOUNTANT' }, limits)).toThrow(
      expect.objectContaining({ code: 'ADJUSTMENT_OVER_LIMIT' }),
    );
    expect(() => assertManualLedgerEntry(big, { role: 'SUPERADMIN' }, limits)).not.toThrow();
  });

  it('does not restrict ordinary charges', () => {
    expect(() =>
      assertManualLedgerEntry({ type: 'DAMAGE', amountCents: 1000, description: 'x' }, { role: 'ADMIN' }, limits),
    ).not.toThrow();
  });
});

describe('monthly fees window and balance (F11/F12)', () => {
  it('limits the billing month to current +/- 1 and the due date to the month', () => {
    const due = new Date('2026-12-11T04:59:59Z');
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2026-12', dueDate: due }, TZ, NOW, false)).not.toThrow();
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2026-11', dueDate: due }, TZ, NOW, false)).not.toThrow();
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2027-01', dueDate: due }, TZ, NOW, false)).not.toThrow();
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2027-02', dueDate: due }, TZ, NOW, false)).toThrow(
      expect.objectContaining({ code: 'BILLING_MONTH_OUT_OF_RANGE' }),
    );
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2026-10', dueDate: due }, TZ, NOW, false)).toThrow(
      expect.objectContaining({ code: 'BILLING_MONTH_OUT_OF_RANGE' }),
    );
    expect(() =>
      assertMonthlyFeeWindow({ billingMonth: '2026-12', dueDate: new Date('2027-02-01T00:00:00Z') }, TZ, NOW, true),
    ).toThrow(expect.objectContaining({ code: 'DUE_DATE_OUT_OF_MONTH' }));
    expect(() => assertMonthlyFeeWindow({ billingMonth: '2026-12', dueDate: due }, TZ, NOW, true)).not.toThrow();
  });

  const at = new Date('2026-12-05T15:00:00Z');
  const entries = [
    { type: 'MONTHLY_FEE', amountCents: 10_000, reference: 'MONTHLY_FEE:2026-12:u1', dueDate: null, createdAt: at },
    { type: 'MONTHLY_FEE', amountCents: 10_000, reference: 'MONTHLY_FEE:2026-12:u2', dueDate: null, createdAt: at },
    { type: 'ADJUSTMENT', amountCents: -10_000, reference: 'MONTHLY_FEE_VOID:2026-12:u2', dueDate: null, createdAt: at },
    { type: 'PAYMENT', amountCents: -10_000, reference: 'TRF-1', description: 'Pago aprobado (X · Ref. 1)', source: 'PROOF', dueDate: null, createdAt: at },
    { type: 'PAYMENT', amountCents: -3_000, reference: 'RESERVATION:r1', description: 'Pago aprobado', source: 'PROOF', dueDate: null, createdAt: at },
    { type: 'PAYMENT', amountCents: -500, reference: 'EFE', description: 'Cobro en efectivo', source: 'MANUAL', dueDate: null, createdAt: at },
    { type: 'PAYMENT', amountCents: -200, reference: 'OLD', description: 'Pago aprobado (Y · Ref. OLD)', source: null, dueDate: null, createdAt: at },
    { type: 'PAYMENT', amountCents: -100, reference: null, description: 'Pago de prueba', source: null, dueDate: null, createdAt: at },
  ];

  it('nets voided fees out of the billed amount and keeps total collected', () => {
    const [row] = summarizeMonthlyBalance(entries, ['2026-12'], TZ);
    expect(row).toEqual({ month: '2026-12', billedCents: 10_000, collectedCents: 13_800 });
  });

  it('splits collections into fees, reservations and manual entries', () => {
    const b = summarizeCollectedBreakdown(entries, ['2026-12'], TZ).get('2026-12');
    expect(b).toEqual({ feesCents: 10_200, reservationsCents: 3_000, manualCents: 600 });
  });
});
