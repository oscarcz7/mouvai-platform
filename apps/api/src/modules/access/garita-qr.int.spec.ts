import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CadastreService } from '../cadastre/cadastre.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { VisitsService } from '../visits/visits.service.js';
import { AccessService } from './access.service.js';
import { encodeVisitQrPayload } from './pass-token.js';

describe('Garita QR verification & Visit Digital Passes (integration)', () => {
  const prisma = new PrismaService();
  const encryption = new FieldEncryptionService();
  const catalog = new CatalogService(prisma);
  const cadastre = new CadastreService(prisma, encryption, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const visits = new VisitsService(prisma, encryption);
  const access = new AccessService(prisma, visits);

  const suffix = generateUuidV7().slice(0, 8);
  const tenantA = generateUuidV7();
  const tenantB = generateUuidV7();

  const ctxA: TenantContext = {
    tenantId: tenantA,
    actorType: 'STAFF',
    actorId: 'guard-a',
    channel: 'DASHBOARD',
    role: 'GUARD',
  };
  const adminA: TenantContext = {
    tenantId: tenantA,
    actorType: 'STAFF',
    actorId: 'admin-a',
    channel: 'DASHBOARD',
    role: 'ADMIN',
  };
  const ctxB: TenantContext = {
    tenantId: tenantB,
    actorType: 'STAFF',
    actorId: 'guard-b',
    channel: 'DASHBOARD',
    role: 'GUARD',
  };

  let unitAId = '';
  let personAId = '';
  let amenityAId = '';

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantA, code: `gqra-${suffix}`, name: `Edificio A ${suffix}`, timezone: 'America/Guayaquil' },
        { id: tenantB, code: `gqrb-${suffix}`, name: `Edificio B ${suffix}`, timezone: 'America/Guayaquil' },
      ],
    });

    await catalog.upsertSettings(adminA, {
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
    await catalog.upsertParkingConfig(adminA, {
      spots: 1,
      freeMinutes: 120,
      overtimeFeeCentsPerHour: 200,
      rounding: 'CEIL_HOUR',
      alertMarginMinutes: 15,
    });
    const unitType = await catalog.upsertUnitType(adminA, {
      code: 'DEPTO',
      name: 'Departamento',
      includedGuests: 3,
    });
    const amenity = await catalog.upsertAmenity(adminA, {
      code: 'BBQ',
      name: 'Terraza BBQ',
      mode: 'EXCLUSIVE',
      capacity: 20,
      maxDurationMinutes: 240,
      schedule: { DAILY: { open: '08:00', close: '22:00' } },
      cleaningFeeCents: 0,
      requiresDeposit: false,
      appliesGuestQuota: false,
      advancePolicy: 'GENERAL',
      hasReader: true,
    });
    amenityAId = amenity.id;

    const unit = await cadastre.createUnit(adminA, {
      number: 'D301',
      floor: 3,
      unitTypeId: unitType.id,
      areaSqm: 80,
      monthlyFeeMode: 'AUTO',
    });
    unitAId = unit.id;

    const person = await cadastre.createPerson(adminA, {
      fullName: 'Lucía Morales',
      nationalId: '1712345678',
      waPhone: '0991112233',
    });
    personAId = person.id;
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
  });

  it('generates signed visit QR passes, verifies & checks in atomically, handles parking full, checkout, expiration, and blocks cross-tenant scans', async () => {
    const baseTime = new Date('2026-12-21T15:00:00Z');
    const created = await visits.registerVisit(ctxA, {
      hostUnitId: unitAId,
      visitorName: 'Andrés Salazar',
      nationalId: '1710009988',
      plate: 'PBC-4321',
      needsParking: true,
      expectedAt: baseTime.toISOString(),
    });

    expect(created.passToken).toBeTruthy();
    expect(created.passUrl).toContain(`/passes/visit/${encodeURIComponent(created.passToken)}`);

    // Staff pass & public pass return QR and masked ID (never raw ID)
    const staffPass = await visits.getVisitPass(ctxA, created.id, baseTime);
    expect(staffPass.status).toBe('PENDING');
    expect(staffPass.unitNumber).toBe('D301');
    expect(staffPass.nationalId).toBe('******9988');
    expect(staffPass.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    const publicPass = await visits.getPublicVisitPass(created.passToken, baseTime);
    expect(publicPass.status).toBe('PENDING');
    expect(publicPass.visitorName).toBe('Andrés Salazar');
    expect(publicPass.nationalId).toBe('******9988');
    expect(publicPass.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(JSON.stringify(publicPass)).not.toContain('1710009988');

    // Cross-tenant isolation: Guard in Building B cannot validate Building A's visit QR
    const crossTenant = await access.verifyQrCode(
      ctxB,
      { code: encodeVisitQrPayload(created.passToken), autoCheckIn: true },
      baseTime,
    );
    expect(crossTenant.kind).toBe('VISIT');
    expect(crossTenant.valid).toBe(false);
    expect(crossTenant.status).toBe('INVALID');

    // Verify without autoCheckIn leaves visit pending
    const dryVerify = await access.verifyQrCode(
      ctxA,
      { code: created.passUrl, autoCheckIn: false },
      baseTime,
    );
    expect(dryVerify.kind).toBe('VISIT');
    expect(dryVerify.valid).toBe(true);
    expect(dryVerify.status).toBe('VALID_PENDING');

    // Verify WITH autoCheckIn checks in atomically and assigns parking spot #1
    const checkedIn = await access.verifyQrCode(
      ctxA,
      { code: encodeVisitQrPayload(created.passToken), autoCheckIn: true },
      baseTime,
    );
    expect(checkedIn.kind).toBe('VISIT');
    expect(checkedIn.valid).toBe(true);
    expect(checkedIn.status).toBe('CHECKED_IN_NOW');
    if (checkedIn.kind === 'VISIT') {
      expect(checkedIn.parkingSpot).toBe(1);
    }

    // Re-scanning an already checked-in visit is idempotent and keeps spot #1
    const rescan = await access.verifyQrCode(
      ctxA,
      { code: encodeVisitQrPayload(created.passToken), autoCheckIn: true },
      new Date(baseTime.getTime() + 10 * 60_000),
    );
    expect(rescan.valid).toBe(false); // V4: pase usado = advertencia, no verde
    expect(rescan.status).toBe('ALREADY_CHECKED_IN');

    // Second visitor needing parking when the single spot is full degrades gracefully
    const secondVisit = await visits.registerVisit(ctxA, {
      hostUnitId: unitAId,
      visitorName: 'Elena Torres',
      nationalId: '1709998877',
      needsParking: true,
      expectedAt: baseTime.toISOString(),
    });
    const fullParkingScan = await access.verifyQrCode(
      ctxA,
      { code: encodeVisitQrPayload(secondVisit.passToken), autoCheckIn: true },
      baseTime,
    );
    expect(fullParkingScan.valid).toBe(true);
    expect(fullParkingScan.status).toBe('VALID_PENDING');
    if (fullParkingScan.kind === 'VISIT') {
      expect(fullParkingScan.checkInError).toContain('parqueaderos');
    }

    // After check-out, scanning the visit QR is denied and public pass hides QR
    await visits.checkOut(ctxA, created.id, new Date(baseTime.getTime() + 30 * 60_000));
    const afterCheckout = await access.verifyQrCode(
      ctxA,
      { code: encodeVisitQrPayload(created.passToken), autoCheckIn: true },
      new Date(baseTime.getTime() + 35 * 60_000),
    );
    expect(afterCheckout.valid).toBe(false);
    expect(afterCheckout.status).toBe('ALREADY_CHECKED_OUT');

    const publicAfterCheckout = await visits.getPublicVisitPass(
      created.passToken,
      new Date(baseTime.getTime() + 35 * 60_000),
    );
    expect(publicAfterCheckout.status).toBe('CHECKED_OUT');
    expect(publicAfterCheckout.qrDataUrl).toBeNull();

    // Expired visit (> 24h after expectedAt)
    const expiredScan = await access.verifyQrCode(
      ctxA,
      { code: encodeVisitQrPayload(secondVisit.passToken), autoCheckIn: true },
      new Date(baseTime.getTime() + 25 * 60 * 60_000),
    );
    expect(expiredScan.valid).toBe(false);
    expect(expiredScan.status).toBe('EXPIRED');

    // Garita scan events were logged in AccessEvent
    const events = await access.listAccessEvents(ctxA, 20);
    expect(events.some((e) => e.readerId === null && e.result === 'GRANTED')).toBe(true);
    expect(events.some((e) => e.readerId === null && e.result === 'DENIED')).toBe(true);
  });

  it('verifies reservation QR codes by card code, employeeNo, and pass URL across time windows, revocation, and tenant boundaries', async () => {
    const startsAt = new Date('2026-12-22T18:00:00Z');
    const endsAt = new Date('2026-12-22T20:00:00Z');

    const reservationId = await prisma.withTenant(adminA, async (tx) => {
      const res = await tx.reservation.create({
        data: {
          id: generateUuidV7(),
          tenantId: tenantA,
          unitId: unitAId,
          personId: personAId,
          startsAt,
          endsAt,
          declaredAttendees: 6,
          status: 'CONFIRMED',
          totalCents: 0,
          amenities: {
            create: [{ id: generateUuidV7(), tenantId: tenantA, amenityId: amenityAId }],
          },
        },
      });
      await access.issueCredentialForReservationInTx(tx, adminA, res.id, new Date('2026-12-22T12:00:00Z'));
      return res.id;
    });

    const ticket = await access.getReservationTicket(adminA, reservationId);
    const insideWindow = new Date('2026-12-22T18:30:00Z');
    const beforeWindow = new Date('2026-12-22T17:00:00Z');
    const afterWindow = new Date('2026-12-22T21:00:00Z');

    // 1. Valid by 10-digit card code
    const byCode = await access.verifyQrCode(ctxA, { code: ticket.credential.code }, insideWindow);
    expect(byCode.kind).toBe('RESERVATION');
    expect(byCode.valid).toBe(true);
    expect(byCode.status).toBe('GRANTED');
    if (byCode.kind === 'RESERVATION') {
      expect(byCode.unitNumber).toBe('D301');
      expect(byCode.personName).toBe('Lucía Morales');
      expect(byCode.amenities).toEqual(['Terraza BBQ']);
      expect(byCode.declaredAttendees).toBe(6);
    }

    // 2. Valid by employeeNo (case-insensitive)
    const byEmp = await access.verifyQrCode(
      ctxA,
      { code: ticket.credential.employeeNo.toLowerCase() },
      insideWindow,
    );
    expect(byEmp.valid).toBe(true);
    expect(byEmp.status).toBe('GRANTED');

    // 3. Valid by full public pass URL
    const byUrl = await access.verifyQrCode(ctxA, { code: ticket.passUrl }, insideWindow);
    expect(byUrl.valid).toBe(true);
    expect(byUrl.status).toBe('GRANTED');

    // 4. Too early
    const early = await access.verifyQrCode(ctxA, { code: ticket.credential.code }, beforeWindow);
    expect(early.valid).toBe(false);
    expect(early.status).toBe('TOO_EARLY');

    // 5. Expired
    const late = await access.verifyQrCode(ctxA, { code: ticket.credential.code }, afterWindow);
    expect(late.valid).toBe(false);
    expect(late.status).toBe('EXPIRED');

    // 6. Cross-tenant isolation (Building B scanning Building A's code or URL)
    const crossCode = await access.verifyQrCode(ctxB, { code: ticket.credential.code }, insideWindow);
    expect(crossCode.valid).toBe(false);
    expect(crossCode.status).toBe('NOT_FOUND');

    const crossUrl = await access.verifyQrCode(ctxB, { code: ticket.passUrl }, insideWindow);
    expect(crossUrl.valid).toBe(false);
    expect(crossUrl.status).toBe('NOT_FOUND');

    // 7. Unknown code
    const unknown = await access.verifyQrCode(ctxA, { code: '9999999999' }, insideWindow);
    expect(unknown.valid).toBe(false);
    expect(unknown.status).toBe('NOT_FOUND');

    // 8. Revoked credential
    await prisma.withTenant(adminA, async (tx) => {
      await access.revokeCredentialsForReservationInTx(tx, adminA, reservationId, insideWindow);
    });
    const revoked = await access.verifyQrCode(ctxA, { code: ticket.credential.code }, insideWindow);
    expect(revoked.valid).toBe(false);
    expect(revoked.status).toBe('REVOKED');
  });
});
