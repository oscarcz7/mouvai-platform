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

const reservation = {
  id: 'r1',
  totalCents: 1000,
  amenities: [{ amenity: { name: 'Home Cine' } }],
};

function fakes(opts: {
  reservation?: typeof reservation | null;
  existingProof?: { id: string; amountCents: number } | null;
  extracted?: { bank: string; amountCents: number; transferDate: string; reference: string } | null;
  downloadFails?: boolean;
  submitError?: Error;
  fileFails?: boolean;
} = {}) {
  const submitted: Array<Record<string, unknown>> = [];
  const files: Array<Record<string, unknown>> = [];
  const prisma = {
    withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        reservation: { findFirst: async () => (opts.reservation === undefined ? reservation : opts.reservation) },
        paymentProof: { findFirst: async () => opts.existingProof ?? null },
        paymentProofFile: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            if (opts.fileFails) throw new Error('db caída');
            files.push(data);
            return data;
          },
        },
      }),
  };
  const billing = {
    submitPaymentProof: async (_ctx: unknown, input: Record<string, unknown>) => {
      if (opts.submitError) throw opts.submitError;
      submitted.push(input);
      return { proof: { id: 'proof-1' }, possibleDuplicate: false };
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
  return { deps, submitted, files };
}

const input = { waMessageId: 'wamid.P1', mediaId: 'media-1', mediaMime: 'image/png' };

describe('handlePaymentProof', () => {
  it('registers the proof for the pending reservation, extracted by AI, and stores the image', async () => {
    const f = fakes();
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/Recibimos tu comprobante de USD 10\.00 para Home Cine/);
    expect(f.submitted[0]).toMatchObject({ unitId: 'u1', reservationId: 'r1', extractedBy: 'AI', amountCents: 1000, fileKey: 'wa:wamid.P1' });
    expect(f.files[0]).toMatchObject({ paymentProofId: 'proof-1', mimeType: 'image/png' });
  });

  it('tells the resident when the amount differs, but still sends it to review', async () => {
    const f = fakes({ extracted: { bank: 'Banco X', amountCents: 500, transferDate: '2026-12-02', reference: 'REF2' } });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(out).toMatch(/no coincide con lo que debes pagar \(USD 10\.00\)/);
    expect(f.submitted).toHaveLength(1);
  });

  it('without a pending reservation it registers nothing', async () => {
    const f = fakes({ reservation: null });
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

  it('if the image cannot be stored the proof stands and the resident is told', async () => {
    const f = fakes({ fileFails: true });
    const out = await handlePaymentProof(f.deps, resident, input);
    expect(f.submitted).toHaveLength(1);
    expect(out).toMatch(/no pude guardar la imagen/);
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
});
