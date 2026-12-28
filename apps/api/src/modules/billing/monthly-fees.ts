import { DomainError } from '@mouvai/domain';
import { monthKeyInZone, monthStartUtc, monthlyFeeDueDate, shiftMonthKey } from '../../common/time/zoned-time.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Resolves the billing month and due date of a monthly fee run.
 * - billingMonth defaults to the current month in the building's timezone.
 * - dueDate defaults to `dueDay` of that month at 23:59:59 local time (clamped to the month's last day).
 */
export function resolveMonthlyFeePeriod(input: {
  billingMonth?: string;
  dueDate?: string;
  timeZone: string;
  dueDay: number | null | undefined;
  now: Date;
}): { billingMonth: string; dueDate: Date } {
  const billingMonth = input.billingMonth ?? monthKeyInZone(input.now, input.timeZone);
  if (!MONTH_RE.test(billingMonth)) {
    throw new DomainError('INVALID_BILLING_MONTH', 'El mes de facturación debe tener formato AAAA-MM.', 422);
  }
  if (input.dueDate !== undefined) {
    const dueDate = new Date(input.dueDate);
    if (Number.isNaN(dueDate.getTime())) {
      throw new DomainError('INVALID_DUE_DATE', 'La fecha de vencimiento no es válida.', 422);
    }
    return { billingMonth, dueDate };
  }
  if (input.dueDay === null || input.dueDay === undefined) {
    throw new DomainError(
      'SETTINGS_NOT_CONFIGURED',
      'Configura los parámetros financieros del edificio (día de vencimiento de la alícuota) antes de generar alícuotas.',
      422,
    );
  }
  return { billingMonth, dueDate: monthlyFeeDueDate(billingMonth, input.dueDay, input.timeZone) };
}

export interface BalanceEntry {
  type: string;
  amountCents: number;
  reference: string | null;
  dueDate: Date | null;
  createdAt: Date;
  description?: string | null;
  source?: string | null;
}

export interface MonthlyBalanceRow {
  month: string;
  /** Fees billed net of voided runs. */
  billedCents: number;
  /** Total collected (fees + reservations + manual). */
  collectedCents: number;
}

export interface CollectedBreakdown {
  feesCents: number;
  reservationsCents: number;
  manualCents: number;
}

/** F11: where a PAYMENT entry came from. Legacy rows (no source) fall back to reference/description. */
export function classifyPayment(e: BalanceEntry): 'FEES' | 'RESERVATIONS' | 'MANUAL' {
  if (e.reference?.startsWith('RESERVATION:')) return 'RESERVATIONS';
  if (e.source === 'MANUAL') return 'MANUAL';
  if (e.source === 'PROOF' || e.description?.startsWith('Pago aprobado')) return 'FEES';
  return e.source ? 'FEES' : 'MANUAL';
}

/** F11: collected amounts per building month split by origin (fees / reservations / manual). */
export function summarizeCollectedBreakdown(
  entries: BalanceEntry[],
  monthKeys: string[],
  timeZone: string,
): Map<string, CollectedBreakdown> {
  const out = new Map<string, CollectedBreakdown>(
    monthKeys.map((m) => [m, { feesCents: 0, reservationsCents: 0, manualCents: 0 }]),
  );
  for (const e of entries) {
    if (e.type !== 'PAYMENT') continue;
    const row = out.get(monthKeyInZone(e.createdAt, timeZone));
    if (!row) continue;
    const kind = classifyPayment(e);
    if (kind === 'FEES') row.feesCents += -e.amountCents;
    else if (kind === 'RESERVATIONS') row.reservationsCents += -e.amountCents;
    else row.manualCents += -e.amountCents;
  }
  return out;
}

/**
 * Groups ledger entries per month (building timezone): MONTHLY_FEE by its billing month (from the
 * `MONTHLY_FEE:YYYY-MM:unit` reference, falling back to the due date), voids (ADJUSTMENT with a
 * `MONTHLY_FEE_VOID:` reference) subtract from their billing month, and PAYMENT by registration date.
 */
export function summarizeMonthlyBalance(
  entries: BalanceEntry[],
  monthKeys: string[],
  timeZone: string,
): MonthlyBalanceRow[] {
  const rows = new Map<string, MonthlyBalanceRow>(
    monthKeys.map((m) => [m, { month: m, billedCents: 0, collectedCents: 0 }]),
  );
  for (const e of entries) {
    if (e.type === 'MONTHLY_FEE') {
      const fromRef = e.reference?.match(/^MONTHLY_FEE:(\d{4}-\d{2}):/)?.[1];
      const month = fromRef ?? monthKeyInZone(e.dueDate ?? e.createdAt, timeZone);
      const row = rows.get(month);
      if (row) row.billedCents += e.amountCents;
    } else if (e.type === 'ADJUSTMENT' && e.reference?.startsWith('MONTHLY_FEE_VOID:')) {
      const month = e.reference.match(/^MONTHLY_FEE_VOID:(\d{4}-\d{2}):/)?.[1];
      const row = month ? rows.get(month) : undefined;
      if (row) row.billedCents += e.amountCents; // negative amount
    } else if (e.type === 'PAYMENT') {
      const row = rows.get(monthKeyInZone(e.createdAt, timeZone));
      if (row) row.collectedCents += -e.amountCents;
    }
  }
  return monthKeys.map((m) => rows.get(m)!);
}

/**
 * WS2/F12: a run can only target the building's current month +/- 1, and an explicit due date must
 * fall inside the billing month (building timezone).
 */
export function assertMonthlyFeeWindow(
  period: { billingMonth: string; dueDate: Date },
  timeZone: string,
  now: Date,
  explicitDueDate: boolean,
): void {
  const current = monthKeyInZone(now, timeZone);
  if (period.billingMonth < shiftMonthKey(current, -1) || period.billingMonth > shiftMonthKey(current, 1)) {
    throw new DomainError(
      'BILLING_MONTH_OUT_OF_RANGE',
      'Solo se pueden generar alícuotas del mes actual, el anterior o el siguiente.',
      422,
    );
  }
  if (explicitDueDate) {
    const start = monthStartUtc(period.billingMonth, timeZone);
    const end = monthStartUtc(shiftMonthKey(period.billingMonth, 1), timeZone);
    if (period.dueDate < start || period.dueDate >= end) {
      throw new DomainError(
        'DUE_DATE_OUT_OF_MONTH',
        'La fecha de vencimiento debe estar dentro del mes de facturación.',
        422,
      );
    }
  }
}

/** F11/F12: ledger reference that voids the monthly fee of a unit for a month. */
export const monthlyFeeVoidRef = (billingMonth: string, unitId: string) => `MONTHLY_FEE_VOID:${billingMonth}:${unitId}`;
