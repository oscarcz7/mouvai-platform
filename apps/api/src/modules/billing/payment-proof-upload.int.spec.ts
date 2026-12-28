import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CadastreService } from '../cadastre/cadastre.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { BillingService } from './billing.service.js';

describe('Comprobante de pago: validación de archivo (S6)', () => {
  const prisma = new PrismaService();
  const enc = new FieldEncryptionService();
  const catalog = new CatalogService(prisma);
  const cadastre = new CadastreService(prisma, enc, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const billing = new BillingService(prisma);
  const tenantId = generateUuidV7();
  const ctx: TenantContext = {
    tenantId,
    actorType: 'STAFF',
    actorId: 'test',
    channel: 'DASHBOARD',
    role: 'SUPERADMIN',
  };
  let unitId = '';
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const NOW = new Date('2026-12-05T12:00:00Z'); // fixed clock: proof dates are validated against it (F5)
  const base = () => ({
    unitId,
    fileKey: 'f',
    bank: 'Banco',
    amountCents: 1000,
    transferDate: '2026-12-01T00:00:00Z',
    reference: `REF-${Math.random()}`,
  });

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: tenantId, code: `pf-${tenantId.slice(0, 8)}`, name: 'PF' } });
    const t = await catalog.upsertUnitType(ctx, { code: 'TP', name: 'Tipo', includedGuests: 1 });
    unitId = (await cadastre.createUnit(ctx, { number: '1', floor: 1, unitTypeId: t.id, monthlyFeeCents: 100 })).id;
  });
  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('acepta un PNG válido y guarda el archivo', async () => {
    const r = await billing.submitPaymentProof(ctx, {
      ...base(),
      fileBase64: png.toString('base64'),
      fileMimeType: 'image/png',
    }, NOW);
    const files = await prisma.withTenant(ctx, (tx) =>
      tx.paymentProofFile.findMany({ where: { paymentProofId: r.proof.id } }),
    );
    expect(files).toHaveLength(1);
    expect(files[0]!.mimeType).toBe('image/png');
  });

  it('rechaza contenido falso, SVG, y archivos grandes sin crear el comprobante', async () => {
    const before = await prisma.withTenant(ctx, (tx) => tx.paymentProof.count());
    await expect(
      billing.submitPaymentProof(ctx, {
        ...base(),
        fileBase64: Buffer.from('<html>x</html>').toString('base64'),
        fileMimeType: 'image/png',
      }, NOW),
    ).rejects.toMatchObject({ code: 'INVALID_PROOF_FILE_CONTENT' });
    await expect(
      billing.submitPaymentProof(ctx, {
        ...base(),
        fileBase64: png.toString('base64'),
        fileMimeType: 'image/svg+xml',
      }, NOW),
    ).rejects.toMatchObject({ code: 'INVALID_PROOF_FILE_TYPE' });
    await expect(
      billing.submitPaymentProof(ctx, {
        ...base(),
        fileBase64: Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)]).toString('base64'),
        fileMimeType: 'image/png',
      }, NOW),
    ).rejects.toMatchObject({ code: 'PROOF_FILE_TOO_LARGE', statusCode: 413 });
    expect(await prisma.withTenant(ctx, (tx) => tx.paymentProof.count())).toBe(before);
  });
});
