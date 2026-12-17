import { describe, expect, it } from 'vitest';
import type { TenantContext } from '@mouvai/domain';
import { releaseOccupancyInTx } from './occupancy-release.js';

const ctx: TenantContext = { tenantId: 't1', actorType: 'STAFF', actorId: 's1', channel: 'DASHBOARD' };
const now = new Date('2026-12-02T10:00:00Z');

function fakeTx(rows: Array<{ id: string; status: string; startsAt: Date }>) {
  const state = { rows: [...rows], audits: 0, cleaningReversed: 0 };
  const tx = {
    reservation: {
      findMany: async () => state.rows,
      updateMany: async ({ where }: { where: { id: string } }) => {
        const row = state.rows.find((r) => r.id === where.id);
        if (!row) return { count: 0 };
        state.rows = state.rows.filter((r) => r.id !== where.id);
        return { count: 1 };
      },
    },
    auditLog: { create: async () => ((state.audits += 1), {}) },
    ledgerEntry: {
      findFirst: async () => null,
      aggregate: async () => ({ _sum: { amountCents: 0 } }),
      create: async () => ({}),
    },
  };
  return { tx: tx as never, state };
}

describe('releaseOccupancyInTx', () => {
  it('cancels future reservations and revokes their credentials', async () => {
    const { tx, state } = fakeTx([{ id: 'r-future', status: 'CONFIRMED', startsAt: new Date('2026-12-03T10:00:00Z') }]);
    const revoked: string[] = [];
    const out = await releaseOccupancyInTx(
      tx,
      ctx,
      { revokeCredentials: async (_t, _c, id) => (revoked.push(id), 1) },
      { personId: 'p1', unitId: 'u1', reason: 'Ocupación finalizada', now },
    );
    expect(out).toEqual({ cancelled: 1, revoked: 1 });
    expect(revoked).toEqual(['r-future']);
    expect(state.audits).toBe(1);
  });

  it('keeps a reservation already in progress but cuts its credential', async () => {
    const { tx, state } = fakeTx([{ id: 'r-now', status: 'CONFIRMED', startsAt: new Date('2026-12-02T09:00:00Z') }]);
    const out = await releaseOccupancyInTx(
      tx,
      ctx,
      { revokeCredentials: async () => 1 },
      { personId: 'p1', unitId: 'u1', reason: 'Ocupación finalizada', now },
    );
    expect(out).toEqual({ cancelled: 0, revoked: 1 });
    expect(state.audits).toBe(0);
  });

  it('does nothing when the person has no active reservations (idempotent second run)', async () => {
    const { tx } = fakeTx([]);
    const out = await releaseOccupancyInTx(
      tx,
      ctx,
      { revokeCredentials: async () => 0 },
      { personId: 'p1', unitId: 'u1', reason: 'Ocupación finalizada', now },
    );
    expect(out).toEqual({ cancelled: 0, revoked: 0 });
  });
});
