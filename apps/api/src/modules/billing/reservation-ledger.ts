import { generateUuidV7 } from '@mouvai/domain';
import type { Prisma } from '@prisma/client';
import { reservationLedgerRef } from './arrears.js';

type Tx = Prisma.TransactionClient;
type Charge = { type?: unknown; amountCents?: unknown };

export function chargeCents(charges: unknown, type: 'CLEANING' | 'EXTRA_GUEST' | 'RENTAL_FEE'): number {
  if (!Array.isArray(charges)) return 0;
  return (charges as Charge[]).reduce(
    (sum, c) => (c.type === type && typeof c.amountCents === 'number' ? sum + c.amountCents : sum),
    0,
  );
}

/**
 * P-12 (decided 2026-11-27): declared extra guests (C01) are charged to the unit account as a
 * pending balance; the reservation is still issued. Posts only the delta vs what is already on
 * the ledger for this reservation, so it is idempotent and handles edits/cancellations
 * (target 0 ⇒ full reversal).
 */
export async function syncExtraGuestCharge(
  tx: Tx,
  params: { tenantId: string; unitId: string; reservationId: string; targetCents: number; now: Date },
): Promise<number> {
  const reference = reservationLedgerRef(params.reservationId);
  const posted = await tx.ledgerEntry.aggregate({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'EXTRA_GUEST' },
    _sum: { amountCents: true },
  });
  const delta = params.targetCents - (posted._sum.amountCents ?? 0);
  if (delta === 0) return 0;
  await tx.ledgerEntry.create({
    data: {
      id: generateUuidV7(params.now.getTime()),
      tenantId: params.tenantId,
      unitId: params.unitId,
      type: 'EXTRA_GUEST',
      amountCents: delta,
      description:
        delta > 0
          ? 'Invitados extra declarados (reserva) — pendiente de pago'
          : 'Reverso de invitados extra (reserva modificada o cancelada)',
      reference,
    },
  });
  return delta;
}

/** Posts the reservation's CLEANING charge once (C03, non-refundable), netted with its payment. */
export async function ensureCleaningCharge(
  tx: Tx,
  params: { tenantId: string; unitId: string; reservationId: string; cleaningCents: number; now: Date },
): Promise<void> {
  if (params.cleaningCents <= 0) return;
  const reference = reservationLedgerRef(params.reservationId);
  const exists = await tx.ledgerEntry.findFirst({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'CLEANING' },
    select: { id: true },
  });
  if (exists) return;
  await tx.ledgerEntry.create({
    data: {
      id: generateUuidV7(params.now.getTime()),
      tenantId: params.tenantId,
      unitId: params.unitId,
      type: 'CLEANING',
      amountCents: params.cleaningCents,
      description: 'Limpieza de áreas comunales (reserva)',
      reference,
    },
  });
}

/**
 * Handles the reservation's CLEANING ledger charge on cancellation according to the tenant's
 * `cancellationPolicy.cleaningFeeHandling` (`NON_REFUNDABLE` | `REFUNDABLE` | `CREDIT`):
 * - If no payment was recorded against the reservation (ADR-0008), an unpaid CLEANING charge is
 *   always reversed.
 * - Once paid: `NON_REFUNDABLE` keeps the charge; `REFUNDABLE` or `CREDIT` reverses it so the
 *   unit account reflects the credit/refund.
 * Returns the reversed amount in cents.
 */
export async function reverseUnpaidCleaningCharge(
  tx: Tx,
  params: {
    tenantId: string;
    unitId: string;
    reservationId: string;
    now: Date;
    cleaningFeeHandling?: string;
  },
): Promise<number> {
  const reference = reservationLedgerRef(params.reservationId);
  const paid = await tx.ledgerEntry.findFirst({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'PAYMENT' },
    select: { id: true },
  });
  const handling = params.cleaningFeeHandling ?? 'NON_REFUNDABLE';
  if (paid && handling === 'NON_REFUNDABLE') return 0;
  const posted = await tx.ledgerEntry.aggregate({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'CLEANING' },
    _sum: { amountCents: true },
  });
  const outstanding = posted._sum.amountCents ?? 0;
  if (outstanding <= 0) return 0;
  const description = !paid
    ? 'Reverso de limpieza: reserva cancelada antes de pagar'
    : handling === 'CREDIT'
      ? 'Crédito a favor por limpieza (reserva cancelada)'
      : 'Devolución de limpieza por cancelación';
  await tx.ledgerEntry.create({
    data: {
      id: generateUuidV7(params.now.getTime()),
      tenantId: params.tenantId,
      unitId: params.unitId,
      type: 'CLEANING',
      amountCents: -outstanding,
      description,
      reference,
    },
  });
  return outstanding;
}

/**
 * Spec 006b: Syncs flexible RENTAL_FEE charges on create/update/cancel.
 * When `allowDecrease` is false (`priceDecreasePolicy === 'NO_REFUND'`), price drops do not credit back.
 */
export async function syncRentalFeeCharge(
  tx: Tx,
  params: {
    tenantId: string;
    unitId: string;
    reservationId: string;
    targetCents: number;
    allowDecrease?: boolean;
    now: Date;
  },
): Promise<number> {
  const reference = reservationLedgerRef(params.reservationId);
  const posted = await tx.ledgerEntry.aggregate({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'RENTAL_FEE' },
    _sum: { amountCents: true },
  });
  const current = posted._sum.amountCents ?? 0;
  const delta = params.targetCents - current;
  if (delta === 0) return 0;
  if (delta < 0 && params.allowDecrease === false) return 0;
  await tx.ledgerEntry.create({
    data: {
      id: generateUuidV7(params.now.getTime()),
      tenantId: params.tenantId,
      unitId: params.unitId,
      type: 'RENTAL_FEE',
      amountCents: delta,
      description:
        delta > 0
          ? 'Tarifa de uso de área comunal (reserva)'
          : 'Ajuste/crédito de tarifa de uso (reserva modificada o cancelada)',
      reference,
    },
  });
  return delta;
}

/** Spec 006b: Posts a late cancellation fee to the unit account (idempotent per reservation). */
export async function postCancellationFeeCharge(
  tx: Tx,
  params: { tenantId: string; unitId: string; reservationId: string; feeCents: number; now: Date },
): Promise<number> {
  if (params.feeCents <= 0) return 0;
  const reference = reservationLedgerRef(params.reservationId);
  const existing = await tx.ledgerEntry.findFirst({
    where: { tenantId: params.tenantId, unitId: params.unitId, reference, type: 'CANCELLATION_FEE' },
    select: { id: true },
  });
  if (existing) return 0;
  await tx.ledgerEntry.create({
    data: {
      id: generateUuidV7(params.now.getTime()),
      tenantId: params.tenantId,
      unitId: params.unitId,
      type: 'CANCELLATION_FEE',
      amountCents: params.feeCents,
      description: 'Cargo por cancelación tardía de reserva',
      reference,
    },
  });
  return params.feeCents;
}

/** Sum of upfront charges (CLEANING + RENTAL_FEE) due before confirmation. Falls back to total if unknown. */
export function upfrontCentsFromCharges(charges: unknown, totalCents: number): number {
  if (!Array.isArray(charges)) return totalCents;
  return (charges as Charge[]).reduce<number>(
    (sum, c) =>
      (c.type === 'CLEANING' || c.type === 'RENTAL_FEE') && typeof c.amountCents === 'number'
        ? sum + c.amountCents
        : sum,
    0,
  );
}
