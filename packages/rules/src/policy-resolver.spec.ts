import { describe, expect, it } from 'vitest';
import { REJECTION_CODES } from '@mouvai/domain';
import {
  evaluateCancellation,
  evaluateModification,
  evaluateReservation,
  formatBuildingPolicyAddendum,
  resolveAmenityPolicy,
  type EvaluationInput,
  type RuleAmenity,
} from './index.js';

const TZ = 'America/Guayaquil';

const BASE_SETTINGS = {
  depositRequiredCents: 20000,
  arrearsToleranceMonths: 2,
  extraGuestDeclaredCents: 500,
  generalAdvanceHours: 24,
  shortNoticeAdvanceMinutes: 60,
  cancellationPolicy: { minHoursBefore: 24, cleaningFeeHandling: 'NON_REFUNDABLE' as const },
};

const BASE_AMENITY: RuleAmenity = {
  id: 'am-1',
  code: 'GYM',
  name: 'Gimnasio',
  capacity: 20,
  maxDurationMinutes: 120,
  schedule: { all: { open: '06:00', close: '22:00' } },
  frequency: { period: 'DAY', max: 2 },
  mode: 'SHARED',
  advancePolicy: 'SHORT_NOTICE_ALLOWED',
  appliesGuestQuota: false,
  requiresDeposit: false,
  cleaningFeeCents: 0,
};

function makeInput(overrides: Partial<EvaluationInput> = {}): EvaluationInput {
  return {
    now: new Date('2026-11-23T10:00:00-05:00'),
    timezone: TZ,
    tenant: BASE_SETTINGS,
    person: { id: 'p-1' },
    unit: {
      id: 'u-1',
      unitType: { code: '2D', includedGuests: 3 },
      arrearsMonths: 0,
      depositBalanceCents: 20000,
      suspendedUntil: null,
      occupancies: [
        {
          personId: 'p-1',
          unitId: 'u-1',
          role: 'OWNER_RESIDENT',
          validFrom: new Date('2026-01-01T00:00:00-05:00'),
        },
      ],
    },
    amenities: [BASE_AMENITY],
    accessRules: [{ amenityId: 'am-1', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
    combos: [],
    request: {
      startsAt: new Date('2026-11-23T14:00:00-05:00'),
      endsAt: new Date('2026-11-23T15:00:00-05:00'),
      declaredAttendees: 1,
    },
    existing: [],
    ...overrides,
  };
}

describe('Spec 006b — per-area reservationPolicy & resolver', () => {
  it('enforces minDurationMinutes, durationStepMinutes, fixedSlots, and maxAdvanceDays', () => {
    const strictGym: RuleAmenity = {
      ...BASE_AMENITY,
      reservationPolicy: {
        schedule: { durationStepMinutes: 30 },
        limits: { minDurationMinutes: 30, maxDurationMinutes: 120, maxAdvanceDays: 7 },
      },
    };

    const tooShort = evaluateReservation(
      makeInput({
        amenities: [strictGym],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T14:15:00-05:00'),
          declaredAttendees: 1,
        },
      }),
    );
    expect(tooShort).toMatchObject({ ok: false, code: REJECTION_CODES.DURATION_BELOW_MINIMUM });

    const badStep = evaluateReservation(
      makeInput({
        amenities: [strictGym],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T14:45:00-05:00'),
          declaredAttendees: 1,
        },
      }),
    );
    expect(badStep).toMatchObject({ ok: false, code: REJECTION_CODES.INVALID_DURATION_STEP });

    const tooFarAhead = evaluateReservation(
      makeInput({
        amenities: [strictGym],
        request: {
          startsAt: new Date('2026-12-10T14:00:00-05:00'),
          endsAt: new Date('2026-12-10T15:00:00-05:00'),
          declaredAttendees: 1,
        },
      }),
    );
    expect(tooFarAhead).toMatchObject({ ok: false, code: REJECTION_CODES.ADVANCE_HORIZON_EXCEEDED });

    // Fixed slots
    const turnHall: RuleAmenity = {
      ...BASE_AMENITY,
      id: 'am-hall',
      maxDurationMinutes: 300,
      reservationPolicy: {
        schedule: {
          fixedSlots: [
            { label: 'Mañana', open: '09:00', close: '14:00' },
            { label: 'Tarde', open: '15:00', close: '20:00' },
          ],
        },
      },
    };
    const badSlot = evaluateReservation(
      makeInput({
        amenities: [turnHall],
        accessRules: [{ amenityId: 'am-hall', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T18:00:00-05:00'),
          declaredAttendees: 1,
        },
      }),
    );
    expect(badSlot).toMatchObject({ ok: false, code: REJECTION_CODES.INVALID_TIME_SLOT });

    const goodSlot = evaluateReservation(
      makeInput({
        amenities: [turnHall],
        accessRules: [{ amenityId: 'am-hall', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T15:00:00-05:00'),
          endsAt: new Date('2026-11-23T20:00:00-05:00'),
          declaredAttendees: 1,
        },
      }),
    );
    expect(goodSlot.ok).toBe(true);
  });

  it('enforces maxHoursPerDay, maxActiveFuture, quotaPoolKey, and bufferMinutes', () => {
    const hydro1: RuleAmenity = {
      ...BASE_AMENITY,
      id: 'am-h1',
      mode: 'EXCLUSIVE',
      reservationPolicy: {
        schedule: { bufferMinutes: 30 },
        limits: {
          maxHoursPerDay: 2,
          maxActiveFuture: 2,
          quotaPoolKey: 'HYDRO',
          frequencyRules: [{ period: 'DAY', max: 2 }],
        },
      },
    };
    const hydro2: RuleAmenity = { ...hydro1, id: 'am-h2', code: 'HYDRO_2' };

    // Existing 1.5h booking in hydro2 from 12:00-13:30:
    // Requesting 13:45-14:45 in hydro1 (total 2.5h > 2h/day across shared pool HYDRO) -> DAILY_HOURS_LIMIT_REACHED
    const exceedsDailyHours = evaluateReservation(
      makeInput({
        amenities: [hydro1],
        allTenantAmenities: [hydro1, hydro2],
        accessRules: [{ amenityId: 'am-h1', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T15:00:00-05:00'),
          declaredAttendees: 1,
        },
        existing: [
          {
            id: 'r-h2',
            unitId: 'u-1',
            amenityIds: ['am-h2'],
            startsAt: new Date('2026-11-23T12:00:00-05:00'),
            endsAt: new Date('2026-11-23T13:30:00-05:00'),
            declaredAttendees: 1,
            status: 'CONFIRMED',
          },
        ],
      }),
    );
    expect(exceedsDailyHours).toMatchObject({
      ok: false,
      code: REJECTION_CODES.DAILY_HOURS_LIMIT_REACHED,
    });

    // Buffer check: another unit booked hydro1 13:00-14:00; requesting 14:15-15:00 violates 30-min buffer -> SLOT_TAKEN
    const bufferConflict = evaluateReservation(
      makeInput({
        amenities: [hydro1],
        accessRules: [{ amenityId: 'am-h1', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:15:00-05:00'),
          endsAt: new Date('2026-11-23T15:00:00-05:00'),
          declaredAttendees: 1,
        },
        existing: [
          {
            id: 'r-other',
            unitId: 'u-2',
            amenityIds: ['am-h1'],
            startsAt: new Date('2026-11-23T13:00:00-05:00'),
            endsAt: new Date('2026-11-23T14:00:00-05:00'),
            declaredAttendees: 1,
            status: 'CONFIRMED',
          },
        ],
      }),
    );
    expect(bufferConflict).toMatchObject({ ok: false, code: REJECTION_CODES.SLOT_TAKEN });
  });

  it('supports HOURLY pricing, APPROVAL_REQUIRED, holidays, and mutuallyExclusiveAmenityIds', () => {
    const salonFull: RuleAmenity = {
      ...BASE_AMENITY,
      id: 'am-full',
      name: 'Salón Completo',
      mode: 'EXCLUSIVE',
      mutuallyExclusiveAmenityIds: ['am-half-a'],
      reservationPolicy: {
        pricing: { model: 'HOURLY', unitAmountCents: 2500, paymentMode: 'APPROVAL_REQUIRED' },
      },
    };

    const okRes = evaluateReservation(
      makeInput({
        amenities: [salonFull],
        accessRules: [{ amenityId: 'am-full', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T16:00:00-05:00'),
          declaredAttendees: 10,
        },
      }),
    );
    expect(okRes).toMatchObject({
      ok: true,
      totalCents: 5000,
      initialStatus: 'PENDING_APPROVAL',
    });

    // Mutually exclusive child hall is already booked -> SLOT_TAKEN
    const mutexConflict = evaluateReservation(
      makeInput({
        amenities: [salonFull],
        accessRules: [{ amenityId: 'am-full', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T16:00:00-05:00'),
          declaredAttendees: 10,
        },
        existing: [
          {
            id: 'r-child',
            unitId: 'u-2',
            amenityIds: ['am-half-a'],
            startsAt: new Date('2026-11-23T15:00:00-05:00'),
            endsAt: new Date('2026-11-23T17:00:00-05:00'),
            declaredAttendees: 5,
            status: 'CONFIRMED',
          },
        ],
      }),
    );
    expect(mutexConflict).toMatchObject({ ok: false, code: REJECTION_CODES.SLOT_TAKEN });

    // Closed holiday -> OUTSIDE_SCHEDULE
    const holidayBlocked = evaluateReservation(
      makeInput({
        amenities: [salonFull],
        accessRules: [{ amenityId: 'am-full', occupancyRole: 'OWNER_RESIDENT', allowed: true }],
        holidays: [{ date: '2026-11-23', name: 'Feriado local', closed: true }],
        request: {
          startsAt: new Date('2026-11-23T14:00:00-05:00'),
          endsAt: new Date('2026-11-23T16:00:00-05:00'),
          declaredAttendees: 10,
        },
      }),
    );
    expect(holidayBlocked).toMatchObject({ ok: false, code: REJECTION_CODES.OUTSIDE_SCHEDULE });
  });

  it('evaluates late-cancellation fees and modification windows/limits cleanly', () => {
    const amenityWithFees: RuleAmenity = {
      ...BASE_AMENITY,
      reservationPolicy: {
        cancel: { minHoursBefore: 24, feeCents: 1500, refundPolicy: 'CREDIT' },
        modify: { enabled: true, minHoursBefore: 12, maxChangesPerReservation: 1, priceDecreasePolicy: 'CREDIT' },
      },
    };
    const policy = resolveAmenityPolicy(BASE_SETTINGS, amenityWithFees);
    const now = new Date('2026-11-23T10:00:00-05:00');
    const startsIn6h = new Date('2026-11-23T16:00:00-05:00');

    const lateCancel = evaluateCancellation({
      now,
      reservationStartsAt: startsIn6h,
      policies: [policy],
      actorIsAdmin: false,
    });
    expect(lateCancel).toMatchObject({ ok: true, outsidePolicy: true, lateFeeCents: 1500, refundPolicy: 'CREDIT' });

    const lateMod = evaluateModification({
      now,
      reservationStartsAt: startsIn6h,
      changeCount: 0,
      policies: [policy],
      actorIsAdmin: false,
    });
    expect(lateMod).toMatchObject({ ok: false, code: REJECTION_CODES.MODIFICATION_TOO_LATE });

    const startsIn48h = new Date('2026-11-25T10:00:00-05:00');
    const modLimit = evaluateModification({
      now,
      reservationStartsAt: startsIn48h,
      changeCount: 1,
      policies: [policy],
      actorIsAdmin: false,
    });
    expect(modLimit).toMatchObject({ ok: false, code: REJECTION_CODES.MODIFICATION_LIMIT_REACHED });

    const addendum = formatBuildingPolicyAddendum('Edificio Demo', [{ amenity: amenityWithFees, policy }]);
    expect(addendum).toContain('Edificio Demo');
    expect(addendum).toContain('USD 15.00');
  });
});
