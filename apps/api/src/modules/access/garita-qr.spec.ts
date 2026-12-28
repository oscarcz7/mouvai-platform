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
  const auditLogs: Array<Record<string, unknown>> = [];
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
      count: async ({ where }: { where: { credentialId?: string; result?: string } }) =>
        accessEvents.filter(
          (e) => e['credentialId'] === where.credentialId && e['result'] === (where.result ?? e['result']),
        ).length,
    },
    tenantSettings: { findUnique: async () => ({ visitEarlyEntryMinutes: 60 }) },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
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
  return { baseTime, accessEvents, auditLogs, visitsService, accessService };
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

  it('no guarda el nombre del visitante en el evento de acceso (S7)', async () => {
    const { baseTime, accessEvents, accessService } = makeHarness();
    const token = signVisitPassToken({
      vid: VISIT_1,
      tid: TENANT_A,
      exp: Math.floor((baseTime.getTime() + 24 * 3600 * 1000) / 1000),
    });
    await accessService.verifyQrCode(guardA, { code: encodeVisitQrPayload(token) }, baseTime);
    expect(accessEvents.length).toBeGreaterThan(0);
    for (const ev of accessEvents) {
      expect(ev['credentialCode']).toBe('PASE VISITA');
      expect(JSON.stringify(ev)).not.toContain('Andrés Salazar');
    }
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
    // V4: a used pass is a visible warning, never a green success.
    expect(again.valid).toBe(false);
    expect(again.status).toBe('ALREADY_CHECKED_IN');
    if (again.kind === 'VISIT') expect(again.warning).toBe('DUPLICATE_SCAN');

    // Every scan was recorded in AccessEvent with readerId = null
    expect(accessEvents).toHaveLength(4);
    expect(accessEvents[0]?.['result']).toBe('DENIED');
    expect(accessEvents[2]?.['result']).toBe('GRANTED');
    expect(accessEvents[2]?.['readerId']).toBeNull();
    expect(accessEvents[3]?.['result']).toBe('DENIED');
    expect((accessEvents[3]?.['rawPayload'] as Record<string, unknown>)['reason']).toBe('DUPLICATE');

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

  describe('WS3 garita: G7 / G8 / G12', () => {
    const adminA: TenantContext = { ...guardA, actorId: 'admin-a', role: 'ADMIN' };

    it('G7: GUARD recibe codigo y employeeNo enmascarados; ADMIN los recibe completos', async () => {
      const { baseTime, accessService } = makeHarness();
      const asGuard = await accessService.verifyQrCode(guardA, { code: '4829103847' }, baseTime);
      const asAdmin = await accessService.verifyQrCode(adminA, { code: '4829103847' }, baseTime);
      if (asGuard.kind !== 'RESERVATION' || asAdmin.kind !== 'RESERVATION') throw new Error('kind');
      expect(asGuard.code).toBe('******3847');
      expect(asGuard.employeeNo).toBe('******CD34');
      expect(JSON.stringify(asGuard)).not.toContain('4829103847');
      expect(asAdmin.code).toBe('4829103847');
      expect(asAdmin.employeeNo).toBe('NXAB12CD34');
    });

    it('G8: avisa OVER_CAPACITY al superar los asistentes declarados sin bloquear el acceso', async () => {
      const { baseTime, accessService } = makeHarness();
      // declaredAttendees = 6: los 6 primeros ingresos no avisan, el 7mo si.
      for (let i = 0; i < 6; i++) {
        const r = await accessService.verifyQrCode(adminA, { code: '4829103847' }, baseTime);
        if (r.kind !== 'RESERVATION') throw new Error('kind');
        expect(r.warning).toBeNull();
        expect(r.valid).toBe(true);
      }
      const seventh = await accessService.verifyQrCode(adminA, { code: '4829103847' }, baseTime);
      if (seventh.kind !== 'RESERVATION') throw new Error('kind');
      expect(seventh.valid).toBe(true);
      expect(seventh.status).toBe('GRANTED');
      expect(seventh.warning).toBe('OVER_CAPACITY');
      expect(seventh.entriesCount).toBe(6);
      expect(seventh.entriesLimit).toBe(6);
      expect(seventh.message).toContain('6 de 6');
    });

    it('G8: un pase denegado (fuera de horario) no cuenta ni avisa capacidad', async () => {
      const { accessService } = makeHarness();
      const early = await accessService.verifyQrCode(
        adminA,
        { code: '4829103847' },
        new Date('2026-12-21T14:00:00Z'),
      );
      if (early.kind !== 'RESERVATION') throw new Error('kind');
      expect(early.valid).toBe(false);
      expect(early.warning).toBeNull();
      expect(early.entriesCount).toBeNull();
    });

    it('G12: el pase publico de visita oculta PII en estados terminales y la muestra mientras es vigente', async () => {
      const base = new Date('2026-12-21T15:00:00Z');
      const token = signVisitPassToken({
        vid: VISIT_1,
        tid: TENANT_A,
        exp: Math.floor((base.getTime() + 24 * 3600 * 1000) / 1000),
      });
      const live = makeHarness();
      const pending = await live.visitsService.getPublicVisitPass(token, base);
      expect(pending.visitorName).toBe('Andrés Salazar');
      expect(pending.plate).toBe('PBC-4321');
      expect(pending.qrDataUrl).toBeTruthy();

      const done = makeHarness({
        visit: {
          id: VISIT_1,
          tenantId: TENANT_A,
          hostUnitId: UNIT_A,
          visitorName: 'Andrés Salazar',
          nationalIdEnc: 'enc',
          nationalIdMask: '******9988',
          plate: 'PBC-4321',
          needsParking: false,
          parkingSpot: null,
          expectedAt: base,
          checkInAt: base,
          checkOutAt: new Date(base.getTime() + 3600_000),
          overtimeCents: 0,
        },
      });
      const terminal = await done.visitsService.getPublicVisitPass(token, new Date(base.getTime() + 2 * 3600_000));
      expect(terminal.status).toBe('CHECKED_OUT');
      expect(terminal.visitorName).toBeNull();
      expect(terminal.nationalId).toBeNull();
      expect(terminal.plate).toBeNull();
      expect(terminal.qrDataUrl).toBeNull();

      const expired = await live.visitsService.getPublicVisitPass(token, new Date(base.getTime() + 30 * 3600_000));
      expect(expired.status).toBe('EXPIRED');
      expect(expired.visitorName).toBeNull();
    });
  });
});

describe('WS4 visitas: ventana de validez, cancelación, auditoría y parqueo opcional', () => {
  const token = () =>
    signVisitPassToken({
      vid: VISIT_1,
      tid: TENANT_A,
      exp: Math.floor((new Date('2026-12-21T15:00:00Z').getTime() + 24 * 3600 * 1000) / 1000),
    });
  const adminA: TenantContext = { ...guardA, actorId: 'admin-a', role: 'ADMIN' };
  const openVisit = (extra: Record<string, unknown> = {}) => ({
    id: VISIT_1,
    tenantId: TENANT_A,
    hostUnitId: UNIT_A,
    visitorName: 'Andrés Salazar',
    nationalIdEnc: 'enc',
    nationalIdMask: '******9988',
    plate: null,
    needsParking: false,
    parkingSpot: null,
    expectedAt: new Date('2026-12-21T15:00:00Z'),
    checkInAt: null,
    checkOutAt: null,
    cancelledAt: null,
    overtimeCents: 0,
    ...extra,
  });

  it('V3: rechaza el pase antes de la ventana (TOO_EARLY) y lo acepta dentro del margen', async () => {
    const { accessService, visitsService } = makeHarness({ visit: openVisit() });
    const early = await accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token()), autoCheckIn: true },
      new Date('2026-12-21T13:30:00Z'),
    );
    expect(early.valid).toBe(false);
    expect(early.status).toBe('TOO_EARLY');
    await expect(
      visitsService.checkIn(guardA, VISIT_1, undefined, new Date('2026-12-21T13:30:00Z')),
    ).rejects.toMatchObject({ code: 'VISIT_TOO_EARLY', statusCode: 409 });

    const { accessService: ok } = makeHarness({ visit: openVisit() });
    const inside = await ok.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token()), autoCheckIn: false },
      new Date('2026-12-21T14:10:00Z'),
    );
    expect(inside.status).toBe('VALID_PENDING');
  });

  it('V3: solo ADMIN con motivo puede saltarse la ventana y queda auditado', async () => {
    const { visitsService, auditLogs } = makeHarness({ visit: openVisit() });
    const early = new Date('2026-12-21T12:00:00Z');
    // Un guardia no puede, ni siquiera con motivo.
    await expect(
      visitsService.checkIn(guardA, VISIT_1, undefined, early, { overrideReason: 'El dueño lo autorizó' }),
    ).rejects.toMatchObject({ code: 'VISIT_TOO_EARLY' });
    // Admin sin motivo tampoco.
    await expect(visitsService.checkIn(adminA, VISIT_1, undefined, early)).rejects.toMatchObject({
      code: 'VISIT_TOO_EARLY',
    });
    await expect(
      visitsService.checkIn(adminA, VISIT_1, undefined, early, { overrideReason: 'ok' }),
    ).rejects.toMatchObject({ code: 'OVERRIDE_REASON_REQUIRED' });
    const done = await visitsService.checkIn(adminA, VISIT_1, undefined, early, {
      overrideReason: 'Llegó antes por emergencia médica',
      source: 'MANUAL',
    });
    expect(done.checkInAt).toBeTruthy();
    const audit = auditLogs.find((a) => a['action'] === 'VISIT_CHECKED_IN');
    expect(audit).toBeTruthy();
    expect(audit?.['actorId']).toBe('admin-a');
    expect(JSON.stringify(audit?.['after'])).toContain('Llegó antes por emergencia médica');
  });

  it('V8: todo check-in deja auditoría con actor, puesto y canal de origen', async () => {
    const { visitsService, auditLogs } = makeHarness({ visit: openVisit({ needsParking: true }) });
    await visitsService.checkIn(guardA, VISIT_1, undefined, new Date('2026-12-21T15:05:00Z'), { source: 'QR' });
    const audit = auditLogs.find((a) => a['action'] === 'VISIT_CHECKED_IN');
    expect(audit?.['actorId']).toBe('guard-a');
    expect(audit?.['channel']).toBe('DASHBOARD');
    expect(audit?.['after']).toMatchObject({ parkingSpot: 1, source: 'QR' });
  });

  it('V2: sin ParkingConfig o con skipParking el ingreso no se bloquea', async () => {
    const noConfig = makeHarness({ visit: openVisit({ needsParking: true }), assignedSpot: null });
    const res = await noConfig.visitsService.checkIn(guardA, VISIT_1, undefined, new Date('2026-12-21T15:05:00Z'));
    expect(res.parkingSpot).toBeNull();
    expect(res.parkingWarning).toContain('no tiene parqueaderos');

    const skip = makeHarness({ visit: openVisit({ needsParking: true }) });
    const res2 = await skip.visitsService.checkIn(guardA, VISIT_1, undefined, new Date('2026-12-21T15:05:00Z'), {
      skipParking: true,
    });
    expect(res2.parkingSpot).toBeNull();
    expect(res2.checkInAt).toBeTruthy();
  });

  it('V5: una visita cancelada no ingresa, el QR dice CANCELLED y el pase público no muestra PII', async () => {
    const harness = makeHarness({ visit: openVisit({ cancelledAt: new Date('2026-12-21T14:00:00Z') }) });
    const scan = await harness.accessService.verifyQrCode(
      guardA,
      { code: encodeVisitQrPayload(token()), autoCheckIn: true },
      new Date('2026-12-21T15:05:00Z'),
    );
    expect(scan.valid).toBe(false);
    expect(scan.status).toBe('CANCELLED');
    await expect(
      harness.visitsService.checkIn(guardA, VISIT_1, undefined, new Date('2026-12-21T15:05:00Z')),
    ).rejects.toMatchObject({ code: 'VISIT_CANCELLED' });

    const pub = await harness.visitsService.getPublicVisitPass(token(), new Date('2026-12-21T15:05:00Z'));
    expect(pub.status).toBe('CANCELLED');
    expect(pub.qrDataUrl).toBeNull();
    expect(pub.visitorName).toBeNull();
    expect(pub.nationalId).toBeNull();
    expect(pub.plate).toBeNull();
    expect(pub.unitNumber).toBeNull();
  });

  it('V5: el pase público de una visita que ya salió tampoco muestra PII', async () => {
    const harness = makeHarness({
      visit: openVisit({ checkInAt: new Date('2026-12-21T15:00:00Z'), checkOutAt: new Date('2026-12-21T16:00:00Z') }),
    });
    const pub = await harness.visitsService.getPublicVisitPass(token(), new Date('2026-12-21T17:00:00Z'));
    expect(pub.status).toBe('CHECKED_OUT');
    expect(pub.visitorName).toBeNull();
    expect(pub.qrDataUrl).toBeNull();
  });
});
