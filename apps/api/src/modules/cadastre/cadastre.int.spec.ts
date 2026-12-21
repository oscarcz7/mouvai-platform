import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { CadastreService } from './cadastre.service.js';

describe('Cadastre integration (Spec 004)', () => {
  const prisma = new PrismaService();
  const encryption = new FieldEncryptionService();
  const catalogService = new CatalogService(prisma);
  const cadastreService = new CadastreService(prisma, encryption, { releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }) } as never);

  const tenantId = generateUuidV7();
  const ctx: TenantContext = {
    tenantId,
    actorType: 'STAFF',
    actorId: 'test-admin',
    channel: 'DASHBOARD',
    role: 'ADMIN',
  };

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.create({
      data: { id: tenantId, code: `cad-${tenantId.slice(0, 8)}`, name: 'Edificio Catastro Test' },
    });
    await catalogService.upsertUnitType(ctx, { code: 'SUITE', name: 'Suite', includedGuests: 3 });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('encrypts national IDs, enforces unique WhatsApp phone, demotes owner when leased, and supports validated import', async () => {
    const unitTypes = await catalogService.listUnitTypes(ctx);
    const suite = unitTypes[0]!;

    const unit = await cadastreService.createUnit(ctx, {
      number: '402',
      floor: 4,
      unitTypeId: suite.id,
      monthlyFeeCents: 12000,
    });

    const owner = await cadastreService.createPerson(ctx, {
      fullName: 'María Propietaria',
      nationalId: '1712345678',
      waPhone: '0984555922',
      email: 'maria@example.com',
    });
    expect(owner.nationalId).toBe('******5678');
    expect(owner.waPhone).toBe('+593984555922');

    // Duplicate WhatsApp phone in same building must fail
    await expect(
      cadastreService.createPerson(ctx, {
        fullName: 'Otra Persona',
        nationalId: '1799999999',
        waPhone: '+593 98 455 5922',
      }),
    ).rejects.toMatchObject({ code: 'PHONE_ALREADY_ASSIGNED' });

    const renter = await cadastreService.createPerson(ctx, {
      fullName: 'Carlos Arrendatario',
      nationalId: '1700001111',
      waPhone: '0991112233',
    });

    await cadastreService.createOccupancy(ctx, {
      personId: owner.id,
      unitId: unit.id,
      role: 'OWNER_RESIDENT',
      validFrom: '2026-01-01T00:00:00Z',
    });
    await cadastreService.createOccupancy(ctx, {
      personId: renter.id,
      unitId: unit.id,
      role: 'LONG_TERM_TENANT',
      validFrom: '2026-05-01T00:00:00Z',
      validTo: '2026-12-01T00:00:00Z',
    });

    const detail = await cadastreService.getUnitDetail(ctx, unit.id, new Date('2026-06-15T00:00:00Z'));
    const ownerRole = detail.effectiveRoles.find((r) => r.personId === owner.id);
    const renterRole = detail.effectiveRoles.find((r) => r.personId === renter.id);
    expect(ownerRole?.effectiveRole).toBe('OWNER_LANDLORD');
    expect(renterRole?.effectiveRole).toBe('LONG_TERM_TENANT');

    // Bulk import preview detects errors and confirms clean rows
    const badPreview = await cadastreService.previewImport(ctx, [
      {
        unitNumber: '501',
        floor: 5,
        unitTypeCode: 'INVALID_TYPE',
        personFullName: 'Ana',
        nationalId: '1711112222',
        waPhone: '0987654321',
        role: 'OWNER_RESIDENT',
        validFrom: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(badPreview.errorCount).toBe(1);

    const imported = await cadastreService.confirmImport(ctx, [
      {
        unitNumber: '501',
        floor: 5,
        unitTypeCode: 'SUITE',
        monthlyFeeCents: 12000,
        personFullName: 'Ana Importada',
        nationalId: '1711112222',
        waPhone: '0987654321',
        role: 'OWNER_RESIDENT',
        validFrom: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(imported.imported).toBe(1);
  });

  it('creates a unit with atomic initialOccupancies (existing + new person), rolls back on failure, supports inline newPerson in createOccupancy, and previews auto fee', async () => {
    const unitTypes = await catalogService.listUnitTypes(ctx);
    const suite = unitTypes[0]!;

    await catalogService.upsertSettings(ctx, {
      monthlyFeePerSqmCents: 200,
      depositRequiredCents: 10000,
      arrearsToleranceMonths: 2,
      paymentProofDeadlineMinutes: 120,
      extraGuestDeclaredCents: 1000,
      extraGuestUndeclaredCents: 2000,
      entryMarginMinutes: 15,
      generalAdvanceHours: 24,
      shortNoticeAdvanceMinutes: 60,
    });
    const preview = await cadastreService.previewAutoMonthlyFee(ctx, '75.5');
    expect(preview).toEqual({ areaSqm: 75.5, feePerSqmCents: 200, autoMonthlyFeeCents: 15100 });

    const landlord = await cadastreService.createPerson(ctx, {
      fullName: 'Flavio Sánchez',
      nationalId: '1709876543',
      waPhone: '0998887766',
    });

    // Atomic unit creation with both existing landlord and new tenant
    const createdUnit = await cadastreService.createUnit(ctx, {
      number: '601',
      floor: 6,
      unitTypeId: suite.id,
      areaSqm: 75.5,
      monthlyFeeMode: 'AUTO',
      initialOccupancies: [
        {
          personId: landlord.id,
          role: 'OWNER_LANDLORD',
          validFrom: '2026-01-01T00:00:00Z',
        },
        {
          newPerson: {
            fullName: 'Lucas Pereira',
            nationalId: '1705554444',
            waPhone: '0997776655',
          },
          role: 'LONG_TERM_TENANT',
          validFrom: '2026-01-01T00:00:00Z',
        },
      ],
    });
    expect(createdUnit.monthlyFeeCents).toBe(15100);

    const detail = await cadastreService.getUnitDetail(ctx, createdUnit.id);
    expect(detail.occupancies).toHaveLength(2);

    // Atomic rollback: duplicate phone inside initialOccupancies must not leave an orphan unit
    await expect(
      cadastreService.createUnit(ctx, {
        number: '602',
        floor: 6,
        unitTypeId: suite.id,
        initialOccupancies: [
          {
            newPerson: {
              fullName: 'Duplicado',
              nationalId: '1701234567',
              waPhone: '0997776655',
            },
            role: 'OWNER_RESIDENT',
            validFrom: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PHONE_ALREADY_ASSIGNED' });

    const unitsAfterRollback = await cadastreService.listUnits(ctx);
    expect(unitsAfterRollback.find((u) => u.number === '602')).toBeUndefined();

    // Atomic inline newPerson via createOccupancy
    await cadastreService.createOccupancy(ctx, {
      unitId: createdUnit.id,
      newPerson: {
        fullName: 'Huésped Inline',
        nationalId: '1703332222',
        waPhone: '0996665544',
      },
      role: 'AIRBNB_GUEST',
      validFrom: '2026-06-01T00:00:00Z',
      validTo: '2026-06-10T23:59:59Z',
    });

    const persons = await cadastreService.listPersons(ctx);
    const inlineGuest = persons.find((p) => p.fullName === 'Huésped Inline');
    expect(inlineGuest?.occupancies).toHaveLength(1);
    expect(inlineGuest?.occupancies[0]?.unit.number).toBe('601');

    // Preview edge cases: empty area returns 0, negative area rejects 422
    expect(await cadastreService.previewAutoMonthlyFee(ctx, '')).toEqual({
      areaSqm: null,
      feePerSqmCents: 200,
      autoMonthlyFeeCents: 0,
    });
    await expect(cadastreService.previewAutoMonthlyFee(ctx, '-5')).rejects.toMatchObject({
      code: 'INVALID_AREA',
    });

    // XOR validation: providing both personId and newPerson must fail cleanly
    await expect(
      cadastreService.createOccupancy(ctx, {
        unitId: createdUnit.id,
        personId: landlord.id,
        newPerson: {
          fullName: 'Conflicto',
          nationalId: '1700009999',
          waPhone: '0991230000',
        },
        role: 'OWNER_RESIDENT',
        validFrom: '2026-01-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'OCCUPANCY_PERSON_REQUIRED' });

    // Atomic rollback when initialOccupancies has invalid dates (validTo <= validFrom)
    await expect(
      cadastreService.createUnit(ctx, {
        number: '603',
        floor: 6,
        unitTypeId: suite.id,
        initialOccupancies: [
          {
            personId: landlord.id,
            role: 'OWNER_RESIDENT',
            validFrom: '2026-06-10T00:00:00Z',
            validTo: '2026-06-01T00:00:00Z',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OCCUPANCY_DATES' });
    const afterBadDate = await cadastreService.listUnits(ctx);
    expect(afterBadDate.find((u) => u.number === '603')).toBeUndefined();
  });
});
