import type { TenantContext } from '@mouvai/domain';
import { generateUuidV7 } from '@mouvai/domain';
import type { Prisma } from '@prisma/client';
import {
  reverseUnpaidCleaningCharge,
  syncExtraGuestCharge,
  syncRentalFeeCharge,
} from '../billing/reservation-ledger.js';

type Tx = Prisma.TransactionClient;

export interface ReleaseDeps {
  revokeCredentials(tx: Tx, ctx: TenantContext, reservationId: string, now: Date): Promise<number>;
}

export const ACTIVE_RESERVATION_STATUSES = [
  'CONFIRMED',
  'PENDING_PAYMENT',
  'IN_REVIEW',
  'PENDING_APPROVAL',
] as const;

/**
 * A person no longer occupies a unit (occupancy removed or expired). Their future reservations in
 * that unit are cancelled, unpaid charges are reversed, and their QR credentials are revoked. A
 * reservation already in progress only loses its credential. Runs inside the caller's transaction
 * and is idempotent: a second call finds nothing left to change.
 */
export async function releaseOccupancyInTx(
  tx: Tx,
  ctx: TenantContext,
  deps: ReleaseDeps,
  params: { personId: string; unitId: string; reason: string; now: Date },
): Promise<{ cancelled: number; revoked: number }> {
  const rows = await tx.reservation.findMany({
    where: {
      tenantId: ctx.tenantId,
      personId: params.personId,
      unitId: params.unitId,
      status: { in: [...ACTIVE_RESERVATION_STATUSES] },
    },
    select: { id: true, status: true, startsAt: true },
  });

  let cancelled = 0;
  let revoked = 0;
  for (const row of rows) {
    if (row.startsAt.getTime() <= params.now.getTime()) {
      revoked += await deps.revokeCredentials(tx, ctx, row.id, params.now);
      continue;
    }
    const claimed = await tx.reservation.updateMany({
      where: { id: row.id, tenantId: ctx.tenantId, status: row.status },
      data: { status: 'CANCELLED', cancellationReason: params.reason },
    });
    if (claimed.count !== 1) continue;

    await syncExtraGuestCharge(tx, {
      tenantId: ctx.tenantId,
      unitId: params.unitId,
      reservationId: row.id,
      targetCents: 0,
      now: params.now,
    });
    await reverseUnpaidCleaningCharge(tx, {
      tenantId: ctx.tenantId,
      unitId: params.unitId,
      reservationId: row.id,
      now: params.now,
    });
    await syncRentalFeeCharge(tx, {
      tenantId: ctx.tenantId,
      unitId: params.unitId,
      reservationId: row.id,
      targetCents: 0,
      allowDecrease: true,
      now: params.now,
    });
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(params.now.getTime()),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action: 'RESERVATION_CANCELLED',
        entity: 'Reservation',
        entityId: row.id,
        channel: ctx.channel,
        before: { status: row.status },
        after: { status: 'CANCELLED', reason: params.reason },
      },
    });
    revoked += await deps.revokeCredentials(tx, ctx, row.id, params.now);
    cancelled += 1;
  }
  return { cancelled, revoked };
}
