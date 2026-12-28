import { describe, expect, it } from 'vitest';
import { DomainError } from '@mouvai/domain';
import { handlePaymentProof, type PaymentProofDeps } from './payment-proof-flow.js';
import { parseExtraction } from './payment-proof-extractor.js';
import type { Resident } from './reservation-tools.js';

const resident: Resident = {
  tenantId: 't1',
  waId: '593978770599',
  phoneNumberId: '1477735932087005',
  personId: 'p1',
  unitId: 'u1',
  fullName: 'Residente Prueba',
};

type Res = { id: string; totalCents: number; charges?: unknown; amenities: Array<{ amenity: { name: string } }> };
const reservation: Res = {
  id: 'r1',
  totalCents: 1000,
  amenities: [{ amenity: { name: 'Home Cine' } }],
};

function fakes(opts: {
  reservations?: Res[];
  approved?: Array<{ reservationId: string; amountCents: number }>;
  existingProof?: { id: string; amountCents: number } | null;
  extracted?: {
    bank: string;
    amountCents: number;
    transferDate: string;
    reference: string;
    recipientAccount?: string;
  } | null;
  downloadFails?: boolean;
  submitError?: Error;
  possibleDuplicate?: boolean;
} = {}) {
  const submitted: Array<Record<string, unknown>> = [];
  const prisma = {
    withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        reservation: { findMany: async () => opts.reservations ?? [reservation] },
        paymentProof: {
          findFirst: async () => opts.existingProof ?? null,
          findMany: async () => opts.approved ?? [],
        },
      }),
  };
  const billing = {
    submitPaymentProof: async (_ctx: unknown, input: Record<string, unknown>) => {
      if (opts.submitError) throw opts.submitError;
      submitted.push(input);
      return { proof: { id: 'proof-1' }, possibleDuplicate: opts.possibleDuplicate ?? false, reviewFlags: [] };
    },
  };
  const deps: PaymentProofDeps = {
    prisma: prisma as never,
    billing: billing as never,
    extractor: { extract: async () => (opts.extracted === undefined ? { bank: 'Banco X', amountCents: 1000, transferDate: '2026-12-02', reference: 'REF1' } : opts.extracted) },
    sender: {
      downloadMedia: async () => {
        if (opts.downloadFails) throw new Error('Meta caído');
        return { data: Buffer.from('png'), mimeType: 'image/png' };
      },
    } as never,
  };
  return { deps, submitted };
}

const input = { waMessageId: 'wamid.P1', mediaId: 'media-1', mediaMime: 'image/png' };

describe('handlePaymentProof', () => {
  it('registers the proof for the pending reservation, extracted by AI, and stores the image', async () => {
    const f = fakes();
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/Recibimos tu comprobante de USD 10\.00 para Home Cine/);
    expect(f.submitted[0]).toMatchObject({ unitId: 'u1', reservationId: 'r1', extractedBy: 'AI', amountCents: 1000, fileKey: 'wa:wamid.P1' });
    // F6: the image travels with the proof (stored in the same transaction by billing).
    expect(f.submitted[0]!['file']).toMatchObject({ mimeType: 'image/png' });
  });

  it('tells the resident when the amount differs, but still sends it to review', async () => {
    const f = fakes({ extracted: { bank: 'Banco X', amountCents: 500, transferDate: '2026-12-02', reference: 'REF2' } });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/no coincide con lo que debes pagar \(USD 10\.00\)/);
    expect(f.submitted).toHaveLength(1);
  });

  it('without a pending reservation it registers nothing', async () => {
    const f = fakes({ reservations: [] });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/No encontré una reserva pendiente de pago/);
    expect(f.submitted).toHaveLength(0);
  });

  it('asks for a clearer photo when the image cannot be read', async () => {
    const f = fakes({ extracted: null });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/No pude leer el comprobante/);
    expect(f.submitted).toHaveLength(0);
  });

  it('does not create a second proof for a retried message', async () => {
    const f = fakes({ existingProof: { id: 'proof-1', amountCents: 1000 } });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/Ya recibimos este comprobante/);
    expect(f.submitted).toHaveLength(0);
  });

  it('reports a failed download without registering anything', async () => {
    const f = fakes({ downloadFails: true });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/No pude descargar la imagen/);
    expect(f.submitted).toHaveLength(0);
  });

  it('a domain rejection from billing is passed to the resident', async () => {
    const f = fakes({ submitError: new DomainError('PAYMENT_PROOF_UNIT_MISMATCH', 'La reserva no pertenece a esa unidad.', 409) });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/No pude registrar el comprobante: La reserva no pertenece/);
  });

  it('F6: an unexpected storage failure registers nothing and asks to retry', async () => {
    const f = fakes({ submitError: new Error('db caída') });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(f.submitted).toHaveLength(0);
    expect(out).toMatch(/No pude guardar tu comprobante/);
  });

  it('F5: unreadable data (invalid date/amount) asks for another photo, not a failure', async () => {
    const f = fakes({ submitError: new DomainError('INVALID_TRANSFER_DATE', 'La fecha de la transferencia no es válida.', 422) });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/Envíame otra foto más clara/);
  });

  it('F7: with several pending reservations it matches by outstanding amount (shared upfront calculation)', async () => {
    const f = fakes({
      reservations: [
        { id: 'r1', totalCents: 9999, charges: [{ type: 'CLEANING', amountCents: 2000 }, { type: 'EXTRA_GUEST', amountCents: 5000 }], amenities: [{ amenity: { name: 'Home Cine' } }] },
        { id: 'r2', totalCents: 3000, amenities: [{ amenity: { name: 'BBQ' } }] },
      ],
      extracted: { bank: 'Banco X', amountCents: 2000, transferDate: '2026-12-02', reference: 'REF9' },
    });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(f.submitted[0]).toMatchObject({ reservationId: 'r1' });
    expect(out).not.toMatch(/no coincide/);
  });

  it('F7: a partially paid IN_REVIEW reservation is a candidate for the balance only', async () => {
    const f = fakes({
      reservations: [{ id: 'r1', totalCents: 1000, amenities: [{ amenity: { name: 'Home Cine' } }] }],
      approved: [{ reservationId: 'r1', amountCents: 400 }],
      extracted: { bank: 'Banco X', amountCents: 600, transferDate: '2026-12-02', reference: 'REF3' },
    });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(f.submitted[0]).toMatchObject({ reservationId: 'r1', amountCents: 600 });
    expect(out).not.toMatch(/no coincide/);
  });

  it('F7: a fully paid reservation is not a candidate', async () => {
    const f = fakes({ approved: [{ reservationId: 'r1', amountCents: 1000 }] });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/No encontré una reserva pendiente de pago/);
  });

  it('F7: ambiguous proof asks which reservation and registers nothing; the caption resolves it', async () => {
    const two = [
      { id: 'r1', totalCents: 1000, amenities: [{ amenity: { name: 'Home Cine' } }] },
      { id: 'r2', totalCents: 1000, amenities: [{ amenity: { name: 'BBQ' } }] },
    ];
    const ask = fakes({ reservations: two });
    const out = await handlePaymentProof(ask.deps, resident, input);
    expect(out).toMatch(/varias reservas pendientes/);
    expect(out).toMatch(/Home Cine/);
    expect(ask.submitted).toHaveLength(0);

    const ok = fakes({ reservations: two });
    await handlePaymentProof(ok.deps, resident, { ...input, caption: 'es del bbq' });
    expect(ok.submitted[0]).toMatchObject({ reservationId: 'r2' });
  });

  it('F3: tells the resident when the proof looks like an already registered one', async () => {
    const f = fakes({ possibleDuplicate: true });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/Se parece a un comprobante ya registrado/);
    expect(f.submitted).toHaveLength(1);
  });

  it('F4: passes the beneficiary read from the image to billing', async () => {
    const f = fakes({ extracted: { bank: 'Banco X', amountCents: 1000, transferDate: '2026-12-02', reference: 'REF1', recipientAccount: '****3456' } });
    await handlePaymentProof(f.deps, resident, input);
    expect(f.submitted[0]).toMatchObject({ recipientAccount: '****3456' });
  });
});

describe('parseExtraction', () => {
  it('accepts a complete answer and converts the amount to cents', () => {
    const out = parseExtraction('{"bank":"Banco X","amount":12.5,"transferDate":"2026-12-02","reference":"AB12"}');
    expect(out).toEqual({ bank: 'Banco X', amountCents: 1250, transferDate: '2026-12-02', reference: 'AB12' });
  });

  it('rejects an answer with a missing or invalid field', () => {
    expect(parseExtraction('{"bank":"X","amount":null,"transferDate":"2026-12-02","reference":"A"}')).toBeNull();
    expect(parseExtraction('{"bank":"X","amount":5,"transferDate":"02/12/2026","reference":"A"}')).toBeNull();
    expect(parseExtraction('{"bank":"","amount":5,"transferDate":"2026-12-02","reference":"A"}')).toBeNull();
  });

  it('rejects text without JSON', () => {
    expect(parseExtraction('No pude leer la imagen')).toBeNull();
  });

  it('F5: rejects a calendar-impossible date', () => {
    expect(parseExtraction('{"bank":"X","amount":5,"transferDate":"2026-02-31","reference":"AB1"}')).toBeNull();
  });

  it('F4: keeps the beneficiary account and name when present', () => {
    const out = parseExtraction(
      '{"bank":"X","amount":5,"transferDate":"2026-12-02","reference":"AB1","recipientAccount":"****3456","recipientName":"Edificio Noah"}',
    );
    expect(out).toMatchObject({ recipientAccount: '****3456', recipientName: 'Edificio Noah' });
  });
});
