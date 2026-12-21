import { describe, expect, it } from 'vitest';
import { DomainError, type TenantContext } from '@mouvai/domain';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { VisitsService } from '../visits/visits.service.js';
import { AccessService } from './access.service.js';
import {
  encodeVisitQrPayload,
  signPassToken,
  signVisitPassToken,
} from './pass-token.js';

const TENANT_A = '01950000-0000-7000-8000-0000000000a1';
const TENANT_B = '01950000-0000-7000-8000-0000000000b2';
const UNIT_A = '01950000-0000-7000-8000-000000000101';
const VISIT_1 = '01950000-0000-7000-8000-000000000201';
const CRED_1 = '01950000-0000-7000-8000-000000000301';
const RES_1 = '01950000-0000-7000-8000-000000000401';
const READER_1 = '01950000-0000-7000-8000-000000000501';

const guardA: TenantContext = {
  tenantId: TENANT_A,
  actorType: 'STAFF',
  actorId: 'guard-a',
  channel: 'DASHBOARD',
  role: 'GUARD',
};

const guardB: TenantContext = {
  tenantId: TENANT_B,
  actorType: 'STAFF',
  actorId: 'guard-b',
  channel: 'DASHBOARD',
  role: 'GUARD',
};

function makeHarness(overrides?: {
  visit?: Record<string, unknown> | null;
  credential?: Record<string, unknown> | null;
  checkInError?: Error;
  assignedSpot?: number | null;
}) {
  const accessEvents: Array<Record<string, unknown>> = [];
  const baseTime = new Date('2026-12-21T15:00:00Z');

  let visitRecord: Record<string, unknown> | null =
    overrides && 'visit' in overrides
      ? (overrides.visit ?? null)
      : {
          id: VISIT_1,
          tenantId: TENANT_A,
          hostUnitId: UNIT_A,
          visitorName: 'Andrés Salazar',
          nationalIdEnc: 'enc',
          nationalIdMask: '******9988',
          plate: 'PBC-4321',
          needsParking: true,
          parkingSpot: null,
          expectedAt: baseTime,
          checkInAt: null,
          checkOutAt: null,
          overtimeCents: 0,
        };

  const credentialRecord: Record<string, unknown> | null =
    overrides && 'credential' in overrides
      ? (overrides.credential ?? null)
      : {
          id: CRED_1,
          tenantId: TENANT_A,
          reservationId: RES_1,
          employeeNo: 'NXAB12CD34',
          code: '4829103847',
          readerIds: [READER_1],
          validFrom: new Date('2026-12-21T14:45:00Z'),
          validTo: new Date('2026-12-21T17:00:00Z'),
          syncStatus: 'LOADED',
          reservation: {
            id: RES_1,
            status: 'CONFIRMED',
            startsAt: new Date('2026-12-21T15:00:00Z'),
            endsAt: new Date('2026-12-21T17:00:00Z'),
            declaredAttendees: 6,
            unit: { number: 'D301' },
            person: { fullName: 'Lucía Morales' },
            amenities: [{ amenity: { name: 'Terraza BBQ' } }],
          },
        };

  const tx = {
    tenant: {
      findUnique: async () => ({
        name: 'Edificio NOAH',
        logoUrl: null,
        timezone: 'America/Guayaquil',
      }),
      findUniqueOrThrow: async () => ({
        name: 'Edificio NOAH',
        logoUrl: null,
        timezone: 'America/Guayaquil',
      }),
    },
    unit: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.tenantId === TENANT_A && where.id === UNIT_A ? { id: UNIT_A, number: 'D301' } : null,
    },
    visit: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) =>
        visitRecord && visitRecord['id'] === where.id && visitRecord['tenantId'] === where.tenantId
          ? visitRecord
          : null,
      findMany: async () => [],
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        if (!visitRecord || visitRecord['checkInAt']) return { count: 0 };
        visitRecord = { ...visitRecord, ...data };
        return { count: 1 };
      },
      findUniqueOrThrow: async () => visitRecord,
    },
    parkingConfig: {
      findUnique: async () => ({
        spots: overrides?.assignedSpot === null ? 0 : 2,
        freeMinutes: 120,
        overtimeFeeCentsPerHour: 200,
        rounding: 'CEIL_HOUR',
        alertMarginMinutes: 15,
      }),
    },
    credential: {
      findFirst: async ({ where }: { where: { tenantId: string; id?: string; OR?: Array<Record<string, string>> } }) => {
        if (!credentialRecord || credentialRecord['tenantId'] !== where.tenantId) return null;
        if (where.id) return credentialRecord['id'] === where.id ? credentialRecord : null;
        if (where.OR) {
          const matched = where.OR.some(
            (clause) =>
              (clause['code'] && clause['code'] === credentialRecord['code']) ||
              (clause['employeeNo'] && clause['employeeNo'] === credentialRecord['employeeNo']),
          );
          return matched ? credentialRecord : null;
        }
        return null;
      },
    },
    reader: {
      findMany: async () => [{ id: READER_1, code: 'BBQ-01', name: 'Puerta BBQ', status: 'ONLINE' }],
    },
    accessEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        accessEvents.push(data);
        return data;
      },
    },
    $executeRaw: async () => 1,
  };

  const prisma = {
    withTenant: async (_ctx: TenantContext, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };

  const visitsService = new VisitsService(prisma as never, new FieldEncryptionService());
  if (overrides?.checkInError) {
    visitsService.checkIn = async () => {
      throw overrides.checkInError;
    };
  }
  const accessService = new AccessService(prisma as never, visitsService);
  return { baseTime, accessEvents, visitsService, accessService };
}

describe('Garita QR verification & Visit Digital Passes (deep unit suite)', () => {
  it('generates staff & public visit passes with QR and never exposes raw national ID', async () => {
    const { baseTime, visitsService } = makeHarness();
    const token = signVisitPassToken({
      vid: VISIT_1,
      tid: TENANT_A,
      exp: Math.floor((baseTime.getTime() + 24 * 3600 * 1000) / 1000),
    });

    const staffPass = await visitsService.getVisitPass(guardA, VISIT_1, baseTime);
    expect(staffPass.status).toBe('PENDING');
    expect(staffPass.unitNumber).toBe('D301');
    expect(staffPass.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(staffPass.whatsappUrl).toContain('https://wa.me/?text=');

    const publicPass = await visitsService.getPublicVisitPass(token, baseTime);
    expect(publicPass.status).toBe('PENDING');
    expect(publicPass.visitorName).toBe('Andrés Salazar');
    expect(publicPass.nationalId).toBe('******9988');
    expect(publicPass.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    await expect(visitsService.getPublicVisitPass('invalid.token', baseTime)).rejects.toMatchObject({
      code: 'INVALID_PASS_TOKEN',
    });
  });

  it('validates visit QR with dry-run, autoCheckIn, idempotent re-scan, parking full fallback, checkout, expiry, and tenant isolation', async () => {
    const { baseTime, accessEvents, accessService } = makeHarness();
    const token = signVisitPassToken({
      vid: VISIT_1,
      tid: TENANT_A,
      exp: Math.floor((baseTime.getTime() + 24 * 3600 * 1000) / 1000),
    });

    // Cross-tenant rejected
    const cross = await accessService.verifyQrCode(
      guardB,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      baseTime,
    );
    expect(cross.valid).toBe(false);
    expect(cross.status).toBe('INVALID');

    // Dry verification (autoCheckIn = false)
    const pending = await accessService.verifyQrCode(
      guardA,
      { code: `https://mouvai.mouvpilatesstudio.com/passes/visit/${token}`, autoCheckIn: false },
      baseTime,
    );
    expect(pending.kind).toBe('VISIT');
    expect(pending.valid).toBe(true);
    expect(pending.status).toBe('VALID_PENDING');

    // Auto check-in assigns parking spot #1
    const checked = await accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      baseTime,
    );
    expect(checked.valid).toBe(true);
    expect(checked.status).toBe('CHECKED_IN_NOW');
    if (checked.kind === 'VISIT') expect(checked.parkingSpot).toBe(1);

    // Re-scan while inside returns ALREADY_CHECKED_IN without failing
    const again = await accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      baseTime,
    );
    expect(again.valid).toBe(true);
    expect(again.status).toBe('ALREADY_CHECKED_IN');

    // Every scan was recorded in AccessEvent with readerId = null
    expect(accessEvents).toHaveLength(4);
    expect(accessEvents[0]?.['result']).toBe('DENIED');
    expect(accessEvents[2]?.['result']).toBe('GRANTED');
    expect(accessEvents[2]?.['readerId']).toBeNull();

    // Full parking degrades gracefully instead of throwing
    const fullHarness = makeHarness({
      checkInError: new DomainError('NO_PARKING_AVAILABLE', 'No hay parqueaderos de visitas disponibles.', 409),
    });
    const fullRes = await fullHarness.accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      baseTime,
    );
    expect(fullRes.valid).toBe(true);
    expect(fullRes.status).toBe('VALID_PENDING');
    if (fullRes.kind === 'VISIT') {
      expect(fullRes.checkInError).toBe('No hay parqueaderos de visitas disponibles.');
    }

    // Already checked out visit is denied
    const outHarness = makeHarness({
      visit: {
        id: VISIT_1,
        tenantId: TENANT_A,
        hostUnitId: UNIT_A,
        visitorName: 'Andrés Salazar',
        nationalIdMask: '******9988',
        plate: null,
        needsParking: false,
        parkingSpot: null,
        expectedAt: baseTime,
        checkInAt: baseTime,
        checkOutAt: new Date(baseTime.getTime() + 60_000),
      },
    });
    const outRes = await outHarness.accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      baseTime,
    );
    expect(outRes.valid).toBe(false);
    expect(outRes.status).toBe('ALREADY_CHECKED_OUT');

    // Expired visit (>24h after expectedAt) is denied
    const expHarness = makeHarness();
    const expRes = await expHarness.accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token), autoCheckIn: true },
      new Date(baseTime.getTime() + 25 * 3600 * 1000),
    );
    expect(expRes.valid).toBe(false);
    expect(expRes.status).toBe('EXPIRED');
  });

  it('validates reservation QR by card code, employeeNo, and pass URL across all status/time/tenant cases', async () => {
    const { baseTime, accessEvents, accessService } = makeHarness();
    const passToken = signPassToken({
      cid: CRED_1,
      tid: TENANT_A,
      exp: Math.floor((baseTime.getTime() + 4 * 3600 * 1000) / 1000),
    });

    // Valid by 10-digit code
    const byCode = await accessService.verifyQrCode(guardA, { code: '4829103847' }, baseTime);
    expect(byCode.kind).toBe('RESERVATION');
    expect(byCode.valid).toBe(true);
    expect(byCode.status).toBe('GRANTED');
    if (byCode.kind === 'RESERVATION') {
      expect(byCode.unitNumber).toBe('D301');
      expect(byCode.amenities).toEqual(['Terraza BBQ']);
      expect(byCode.declaredAttendees).toBe(6);
      expect(byCode.readers).toHaveLength(1);
    }

    // Valid by employeeNo (lowercase)
    const byEmp = await accessService.verifyQrCode(guardA, { code: 'nxab12cd34' }, baseTime);
    expect(byEmp.valid).toBe(true);
    expect(byEmp.status).toBe('GRANTED');

    // Valid by public pass URL
    const byUrl = await accessService.verifyQrCode(
      guardA,
      { code: `https://mouvai.mouvpilatesstudio.com/passes/${passToken}` },
      baseTime,
    );
    expect(byUrl.valid).toBe(true);
    expect(byUrl.status).toBe('GRANTED');

    // Too early (before validFrom 14:45Z)
    const early = await accessService.verifyQrCode(
      guardA,
      { code: '4829103847' },
      new Date('2026-12-21T14:00:00Z'),
    );
    expect(early.valid).toBe(false);
    expect(early.status).toBe('TOO_EARLY');

    // Expired (after validTo 17:00Z)
    const expired = await accessService.verifyQrCode(
      guardA,
      { code: '4829103847' },
      new Date('2026-12-21T18:00:00Z'),
    );
    expect(expired.valid).toBe(false);
    expect(expired.status).toBe('EXPIRED');

    // Unknown code
    const unknown = await accessService.verifyQrCode(guardA, { code: '0000000000' }, baseTime);
    expect(unknown.valid).toBe(false);
    expect(unknown.status).toBe('NOT_FOUND');

    // Cross-tenant isolation (Building B scanning Building A's code and URL)
    const crossCode = await accessService.verifyQrCode(guardB, { code: '4829103847' }, baseTime);
    expect(crossCode.valid).toBe(false);
    expect(crossCode.status).toBe('NOT_FOUND');

    const crossUrl = await accessService.verifyQrCode(
      guardB,
      { code: `https://mouvai.mouvpilatesstudio.com/passes/${passToken}` },
      baseTime,
    );
    expect(crossUrl.valid).toBe(false);
    expect(crossUrl.status).toBe('NOT_FOUND');

    // Revoked reservation credential
    const revHarness = makeHarness({
      credential: {
        id: CRED_1,
        tenantId: TENANT_A,
        reservationId: RES_1,
        employeeNo: 'NXAB12CD34',
        code: '4829103847',
        readerIds: [],
        validFrom: new Date('2026-12-21T14:45:00Z'),
        validTo: new Date('2026-12-21T17:00:00Z'),
        syncStatus: 'REVOKED',
        reservation: {
          id: RES_1,
          status: 'CANCELLED',
          startsAt: new Date('2026-12-21T15:00:00Z'),
          endsAt: new Date('2026-12-21T17:00:00Z'),
          declaredAttendees: 6,
          unit: { number: 'D301' },
          person: { fullName: 'Lucía Morales' },
          amenities: [{ amenity: { name: 'Terraza BBQ' } }],
        },
      },
    });
    const revRes = await revHarness.accessService.verifyQrCode(guardA, { code: '4829103847' }, baseTime);
    expect(revRes.valid).toBe(false);
    expect(revRes.status).toBe('REVOKED');

    expect(accessEvents.length).toBeGreaterThanOrEqual(7);
  });
});
