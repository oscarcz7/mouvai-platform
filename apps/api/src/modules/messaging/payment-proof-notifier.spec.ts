import { describe, expect, it } from 'vitest';
import { PaymentProofNotifier, type ProofReviewedJob } from './payment-proof-notifier.service.js';

function makeNotifier(opts: { sendFails?: boolean; person?: boolean; phoneNumberId?: string | null } = {}) {
  const sent: Array<{ to: string; body: string }> = [];
  const audits: Array<Record<string, unknown>> = [];
  const proof = { id: 'p1', amountCents: 1500, reservationId: 'r1', submittedBy: 'person-1', rejectionReason: 'Monto incorrecto' };
  const tx = {
    paymentProof: { findFirst: async () => proof },
    reservation: {
      findFirst: async () => ({
        status: 'PENDING_PAYMENT',
        holdExpiresAt: new Date('2026-12-11T20:00:00Z'),
        personId: 'person-1',
        amenities: [{ amenity: { name: 'Home Cine' } }],
      }),
    },
    person: { findFirst: async () => (opts.person === false ? null : { waPhone: '+593 99 877 0599' }) },
    collectionReceipt: { findFirst: async () => ({ receiptCode: 'REC-000007' }) },
    $executeRaw: async () => 1,
    auditLog: { create: async ({ data }: { data: Record<string, unknown> }) => audits.push(data) },
  };
  const prisma = {
    tenant: {
      findUnique: async () => ({
        whatsappPhoneNumberId: opts.phoneNumberId === undefined ? 'pn1' : opts.phoneNumberId,
        timezone: 'America/Guayaquil',
      }),
    },
    withTenant: async (_c: unknown, fn: (t: unknown) => Promise<unknown>) => fn(tx),
  };
  const sender = {
    sendText: async (m: { to: string; body: string }) => {
      if (opts.sendFails) throw new Error('fuera de la ventana de 24h');
      sent.push(m);
      return 'wamid.OUT1';
    },
  };
  const notifier = new PaymentProofNotifier(prisma as never, {} as never, sender as never);
  return { notifier, sent, audits };
}

const base: ProofReviewedJob = { tenantId: 't1', proofId: 'p1', kind: 'APPROVED' };

describe('PaymentProofNotifier (F8)', () => {
  it('tells the resident the reservation is confirmed after approval and audits without the phone', async () => {
    const { notifier, sent, audits } = makeNotifier();
    expect(await notifier.handle({ ...base, reservationConfirmed: true, outstandingCents: 0 })).toBe('sent');
    expect(sent[0]!.to).toBe('593998770599');
    expect(sent[0]!.body).toMatch(/Aprobamos tu pago de USD 15\.00 \(recibo REC-000007\)\. Tu reserva de Home Cine quedó confirmada/);
    expect(JSON.stringify(audits)).not.toContain('593998770599');
    expect(audits[0]).toMatchObject({ action: 'PAYMENT_NOTIFIED' });
  });

  it('reports the remaining balance on a partial approval and the anomaly on a dead reservation', async () => {
    const { notifier, sent } = makeNotifier();
    await notifier.handle({ ...base, reservationConfirmed: false, outstandingCents: 500 });
    expect(sent[0]!.body).toMatch(/Aún faltan USD 5\.00/);
    await notifier.handle({ ...base, anomaly: 'RESERVATION_EXPIRED' });
    expect(sent[1]!.body).toMatch(/ya no estaba vigente/);
  });

  it('on rejection gives the reason and the renewed hold window', async () => {
    const { notifier, sent } = makeNotifier();
    await notifier.handle({ ...base, kind: 'REJECTED' });
    expect(sent[0]!.body).toMatch(/No pudimos aprobar tu comprobante de USD 15\.00\. Motivo: Monto incorrecto\./);
    expect(sent[0]!.body).toMatch(/sigue apartada hasta/);
  });

  it('skips when there is nobody to notify or no WhatsApp number', async () => {
    expect(await makeNotifier({ person: false }).notifier.handle(base)).toBe('skipped');
    expect(await makeNotifier({ phoneNumberId: null }).notifier.handle(base)).toBe('skipped');
  });

  it('a failed send (outside the 24h window) is audited and does not throw', async () => {
    const { notifier, audits } = makeNotifier({ sendFails: true });
    expect(await notifier.handle(base)).toBe('failed');
    expect(audits[0]).toMatchObject({ action: 'PAYMENT_NOTIFY_FAILED' });
  });
});
