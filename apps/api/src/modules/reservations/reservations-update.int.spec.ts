import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { BillingService } from '../billing/billing.service.js';
import { CadastreService } from '../cadastre/cadastre.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { type BuildingConfigImportJson, TenantsService } from '../tenants/tenants.service.js';
import { ReservationsService } from './reservations.service.js';

describe('Reservations integration: modify (PATCH) an existing reservation', () => {
  const prisma = new PrismaService();
  const encryption = new FieldEncryptionService();
  const tenantsService = new TenantsService(prisma);
  const catalogService = new CatalogService(prisma);
  const cadastreService = new CadastreService(prisma, encryption, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const billingService = new BillingService(prisma);
  const reservationsService = new ReservationsService(prisma);

  const suffix = generateUuidV7().slice(0, 8);
  let ctx: TenantContext;
  let unitId = '';
  let personId = '';
  let gymId = '';

  beforeAll(async () => {
    await prisma.$connect();
    const raw = readFileSync(resolve(process.cwd(), '../../seed/noah.config.json'), 'utf8');
    const parsed = JSON.parse(raw) as BuildingConfigImportJson;
    parsed.tenant.code = `upd-${suffix}`;
    parsed.tenant.name = `Edificio Modificar ${suffix}`;

    const imported = await tenantsService.importConfig(parsed, 'test-admin');
    ctx = {
      tenantId: imported.tenantId,
      actorType: 'STAFF',
      actorId: 'test-admin',
      channel: 'DASHBOARD',
      role: 'ADMIN',
    };

    const [unitTypes, amenities] = await Promise.all([
      catalogService.listUnitTypes(ctx),
      catalogService.listAmenities(ctx),
    ]);
    const suite = unitTypes.find((ut) => ut.code === '2D')!;
    gymId = amenities.find((a) => a.code === 'GYM')!.id;

    const unit = await cadastreService.createUnit(ctx, {
      number: '401',
      floor: 4,
      unitTypeId: suite.id,
      monthlyFeeCents: 12000,
    });
    unitId = unit.id;

    const person = await cadastreService.createPerson(ctx, {
      fullName: 'Residente Modifica',
      nationalId: '1710004001',
      waPhone: '0983333333',
    });
    personId = person.id;

    await cadastreService.createOccupancy(ctx, {
      personId,
      unitId,
      role: 'OWNER_RESIDENT',
      validFrom: '2026-01-01T00:00:00Z',
    });
    await billingService.recordDepositMovement(ctx, {
      unitId,
      type: 'DEPOSIT',
      amountCents: 20000,
      reason: 'Garantía inicial',
    });
  });

  afterAll(async () => {
    if (ctx?.tenantId) {
      await prisma.tenant.deleteMany({ where: { id: ctx.tenantId } });
    }
    await prisma.$disconnect();
  });

  it('modifies the hours of a CONFIRMED gym reservation and keeps the same id', async () => {
    const now = new Date('2026-11-23T10:00:00-05:00');
    const created = await reservationsService.create(
      ctx,
      {
        unitId,
        personId,
        amenityIds: [gymId],
        startsAt: '2026-11-23T19:00:00-05:00',
        endsAt: '2026-11-23T20:00:00-05:00',
        declaredAttendees: 1,
        idempotencyKey: `upd-gym-${suffix}`,
      },
      now,
    );
    expect(created.status).toBe('CONFIRMED');

    const updated = await reservationsService.update(
      ctx,
      created.id,
      {
        amenityIds: [gymId],
        startsAt: '2026-11-23T17:00:00-05:00',
        endsAt: '2026-11-23T18:00:00-05:00',
        declaredAttendees: 1,
      },
      now,
    );

    expect(updated.id).toBe(created.id);
    expect(updated.status).toBe('CONFIRMED');
    expect(updated.startsAt.toISOString()).toBe('2026-11-23T22:00:00.000Z');
    expect(updated.endsAt.toISOString()).toBe('2026-11-23T23:00:00.000Z');
  });
});
