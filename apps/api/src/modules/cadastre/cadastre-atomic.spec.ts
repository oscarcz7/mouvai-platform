import { describe, expect, it } from 'vitest';
import { type TenantContext } from '@mouvai/domain';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CadastreService } from './cadastre.service.js';

const TENANT_ID = '01950000-0000-7000-8000-0000000000c1';
const UNIT_TYPE_ID = '01950000-0000-7000-8000-0000000000c2';
const EXISTING_PERSON_ID = '01950000-0000-7000-8000-0000000000c3';
const EXISTING_UNIT_ID = '01950000-0000-7000-8000-0000000000c4';

const ctx: TenantContext = {
  tenantId: TENANT_ID,
  actorType: 'STAFF',
  actorId: 'admin-1',
  channel: 'DASHBOARD',
  role: 'ADMIN',
};

function makeCadastreHarness() {
  const createdUnits: Array<Record<string, unknown>> = [];
  const createdPersons: Array<Record<string, unknown>> = [];
  const createdOccupancies: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];
  const phonesInDb = new Set<string>(['+593999000111']);

  const tx = {
    tenantSettings: {
      findUnique: async () => ({ monthlyFeePerSqmCents: 200 }),
    },
    unitType: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.id === UNIT_TYPE_ID && where.tenantId === TENANT_ID
          ? { id: UNIT_TYPE_ID, code: 'SUITE', name: 'Suite', bedrooms: 2 }
          : null,
    },
    unit: {
      findUnique: async () => null,
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.id === EXISTING_UNIT_ID && where.tenantId === TENANT_ID ? { id: EXISTING_UNIT_ID } : null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        createdUnits.push(data);
        return data;
      },
    },
    person: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.id === EXISTING_PERSON_ID && where.tenantId === TENANT_ID ? { id: EXISTING_PERSON_ID } : null,
      findUnique: async ({ where }: { where: { tenantId_waPhone: { waPhone: string } } }) =>
        phonesInDb.has(where.tenantId_waPhone.waPhone) ? { id: 'dup-person' } : null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        phonesInDb.add(String(data['waPhone']));
        createdPersons.push(data);
        return { ...data, isActive: true };
      },
    },
    occupancy: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        createdOccupancies.push(data);
        return data;
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
  };

  let transactionCalls = 0;
  const prisma = {
    withTenant: async (_c: TenantContext, fn: (t: typeof tx) => Promise<unknown>) => {
      transactionCalls++;
      return fn(tx);
    },
  };

  const service = new CadastreService(prisma as never, new FieldEncryptionService(), {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);

  return {
    service,
    createdUnits,
    createdPersons,
    createdOccupancies,
    auditLogs,
    getTransactionCalls: () => transactionCalls,
  };
}

describe('Cadastre atomic flows & fee preview (unit suite)', () => {
  it('computes automatic monthly fee preview on server and rejects negative/NaN area', async () => {
    const { service } = makeCadastreHarness();
    expect(await service.previewAutoMonthlyFee(ctx, '75.5')).toEqual({
      areaSqm: 75.5,
      feePerSqmCents: 200,
      autoMonthlyFeeCents: 15100,
    });
    expect(await service.previewAutoMonthlyFee(ctx, '')).toEqual({
      areaSqm: null,
      feePerSqmCents: 200,
      autoMonthlyFeeCents: 0,
    });
    await expect(service.previewAutoMonthlyFee(ctx, '-1')).rejects.toMatchObject({ code: 'INVALID_AREA' });
    await expect(service.previewAutoMonthlyFee(ctx, 'abc')).rejects.toMatchObject({ code: 'INVALID_AREA' });
  });

  it('creates unit + existing landlord + inline new tenant in ONE single transaction with full audit trail', async () => {
    const { service, createdUnits, createdPersons, createdOccupancies, auditLogs, getTransactionCalls } =
      makeCadastreHarness();

    await service.createUnit(ctx, {
      number: 'd405',
      floor: 4,
      unitTypeId: UNIT_TYPE_ID,
      areaSqm: 75,
      monthlyFeeMode: 'AUTO',
      initialOccupancies: [
        {
          personId: EXISTING_PERSON_ID,
          role: 'OWNER_LANDLORD',
          validFrom: '2026-01-01T00:00:00Z',
        },
        {
          newPerson: {
            fullName: 'Gabriela Riugida',
            nationalId: '1712345678',
            waPhone: '0991234567',
            email: 'gabriela@example.com',
          },
          role: 'LONG_TERM_TENANT',
          validFrom: '2026-01-01T00:00:00Z',
        },
      ],
    });

    expect(getTransactionCalls()).toBe(1);
    expect(createdUnits).toHaveLength(1);
    expect(createdUnits[0]?.['number']).toBe('D405');
    expect(createdUnits[0]?.['monthlyFeeCents']).toBe(15000);
    expect(createdPersons).toHaveLength(1);
    expect(createdPersons[0]?.['waPhone']).toBe('+593991234567');
    expect(createdOccupancies).toHaveLength(2);
    expect(auditLogs.map((l) => l['action'])).toEqual([
      'UNIT_CREATED',
      'OCCUPANCY_CREATED',
      'PERSON_CREATED',
      'OCCUPANCY_CREATED',
    ]);
  });

  it('rejects duplicate phone, invalid dates, and personId+newPerson conflict inside transaction', async () => {
    const { service } = makeCadastreHarness();

    await expect(
      service.createUnit(ctx, {
        number: 'D406',
        floor: 4,
        unitTypeId: UNIT_TYPE_ID,
        initialOccupancies: [
          {
            newPerson: { fullName: 'Dup', nationalId: '1712345678', waPhone: '0999000111' },
            role: 'OWNER_RESIDENT',
            validFrom: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PHONE_ALREADY_ASSIGNED' });

    await expect(
      service.createOccupancy(ctx, {
        unitId: EXISTING_UNIT_ID,
        personId: EXISTING_PERSON_ID,
        newPerson: { fullName: 'Both', nationalId: '1712345678', waPhone: '0998887777' },
        role: 'OWNER_RESIDENT',
        validFrom: '2026-01-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'OCCUPANCY_PERSON_REQUIRED' });

    await expect(
      service.createOccupancy(ctx, {
        unitId: EXISTING_UNIT_ID,
        role: 'OWNER_RESIDENT',
        validFrom: '2026-01-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'OCCUPANCY_PERSON_REQUIRED' });

    await expect(
      service.createOccupancy(ctx, {
        unitId: EXISTING_UNIT_ID,
        personId: EXISTING_PERSON_ID,
        role: 'AIRBNB_GUEST',
        validFrom: '2026-06-10T00:00:00Z',
        validTo: '2026-06-05T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OCCUPANCY_DATES' });
  });
});
