import { REJECTION_CODES, resolveEffectiveRole, type ResolvedAmenityPolicy } from '@mouvai/domain';
import { resolveAmenityPolicy } from './policy-resolver.js';
import {
  getLocalDateParts,
  getLocalDayName,
  getLocalFullDayName,
  parseHhmmToMinutes,
} from './timezone.js';
import {
  type EvaluationInput,
  type EvaluationResult,
  type ReservationCharge,
  type RuleAmenityDaySchedule,
  type RuleAmenityScheduleWindow,
} from './types.js';

const FREQUENCY_COUNTED_STATUSES = new Set([
  'PENDING_APPROVAL',
  'CONFIRMED',
  'IN_REVIEW',
  'PENDING_PAYMENT',
  'COMPLETED',
]);

const OVERLAP_ACTIVE_STATUSES = new Set([
  'PENDING_APPROVAL',
  'CONFIRMED',
  'IN_REVIEW',
  'PENDING_PAYMENT',
  'ADMIN_BLOCK',
]);

function overlaps(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();
}

function overlapsWithBuffer(
  reqStart: Date,
  reqEnd: Date,
  resStart: Date,
  resEnd: Date,
  bufferMinutes: number,
): boolean {
  const bufMs = Math.max(0, bufferMinutes) * 60_000;
  return reqStart.getTime() < resEnd.getTime() + bufMs && resStart.getTime() - bufMs < reqEnd.getTime();
}

function peakSimultaneousAttendees(
  windowStart: Date,
  windowEnd: Date,
  overlapping: ReadonlyArray<{ startsAt: Date; endsAt: Date; declaredAttendees: number }>,
): number {
  const wStart = windowStart.getTime();
  const wEnd = windowEnd.getTime();
  const events: Array<{ t: number; delta: number }> = [];
  for (const r of overlapping) {
    const start = Math.max(wStart, r.startsAt.getTime());
    const end = Math.min(wEnd, r.endsAt.getTime());
    if (start < end) {
      events.push({ t: start, delta: r.declaredAttendees });
      events.push({ t: end, delta: -r.declaredAttendees });
    }
  }
  // Half-open [start, end): process departures (delta < 0) before arrivals at the same timestamp
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let current = 0;
  let peak = 0;
  for (const ev of events) {
    current += ev.delta;
    if (current > peak) peak = current;
  }
  return peak;
}

function toWindows(raw: RuleAmenityDaySchedule | undefined | null): RuleAmenityScheduleWindow[] {
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function fitsWithinWindows(
  startMinutes: number,
  endMinutes: number,
  sameDay: boolean,
  allowOvernight: boolean,
  windows: RuleAmenityScheduleWindow[],
): boolean {
  if (windows.length === 0) return false;
  if (sameDay) {
    return windows.some((w) => {
      const openMin = parseHhmmToMinutes(w.open);
      const closeMin = parseHhmmToMinutes(w.close);
      if (closeMin > openMin) {
        return startMinutes >= openMin && endMinutes <= closeMin;
      }
      // Overnight window like 20:00 -> 02:00: same-day booking valid either >= open or <= close
      return allowOvernight && (startMinutes >= openMin || endMinutes <= closeMin);
    });
  }
  if (!allowOvernight) return false;
  return windows.some((w) => {
    const openMin = parseHhmmToMinutes(w.open);
    const closeMin = parseHhmmToMinutes(w.close);
    // Cross-midnight window (e.g. open 20:00, close 02:00) or standard full-day overnight allowance
    if (closeMin <= openMin) {
      return startMinutes >= openMin && endMinutes <= closeMin;
    }
    return startMinutes >= openMin;
  });
}

/**
 * Pure deterministic reservation rules engine (R01–R10, C01, C03 + Spec 006b policies).
 * Stops at the first rejection in rule order. Zero I/O, zero system clock calls.
 */
export function evaluateReservation(input: EvaluationInput): EvaluationResult {
  const {
    now,
    timezone,
    tenant,
    person,
    unit,
    amenities,
    allTenantAmenities,
    accessRules,
    combos,
    holidays,
    request,
    existing,
  } = input;

  if (amenities.length === 0) {
    return {
      ok: false,
      code: REJECTION_CODES.AMENITY_NOT_RESERVABLE,
      details: { reason: 'No amenities requested' },
    };
  }

  const policiesByAmenity = new Map<string, ResolvedAmenityPolicy>();
  for (const amenity of amenities) {
    policiesByAmenity.set(amenity.id, resolveAmenityPolicy(tenant, amenity));
  }
  const policyOf = (id: string) => policiesByAmenity.get(id)!;

  // R01 · Ocupación vigente
  const effectiveRole = resolveEffectiveRole(person.id, unit.occupancies, request.startsAt, {
    demoteOwnerWithLongTermTenant: tenant.demoteOwnerWithLongTermTenant,
  });
  if (!effectiveRole) {
    return {
      ok: false,
      code: REJECTION_CODES.NO_ACTIVE_OCCUPANCY,
      details: { personId: person.id, unitId: unit.id },
    };
  }

  // R02 · Rol permitido en cada área solicitada
  for (const amenity of amenities) {
    const rule = accessRules.find(
      (r) => r.amenityId === amenity.id && r.occupancyRole === effectiveRole,
    );
    if (!rule || !rule.allowed) {
      return {
        ok: false,
        code: REJECTION_CODES.ROLE_NOT_ALLOWED,
        details: { amenityId: amenity.id, amenityCode: amenity.code, role: effectiveRole },
      };
    }
  }

  // R03 · Sin suspensión administrativa
  if (unit.suspendedUntil && unit.suspendedUntil.getTime() > now.getTime()) {
    return {
      ok: false,
      code: REJECTION_CODES.UNIT_SUSPENDED,
      details: { suspendedUntil: unit.suspendedUntil.toISOString() },
    };
  }

  // R04 · Mora (respeta exención por área en Spec 006b)
  const anyChecksArrears = amenities.some((a) => !policyOf(a.id).limits.exemptFromArrears);
  if (anyChecksArrears && unit.arrearsMonths > tenant.arrearsToleranceMonths) {
    return {
      ok: false,
      code: REJECTION_CODES.ARREARS_LIMIT_EXCEEDED,
      details: {
        arrearsMonths: unit.arrearsMonths,
        toleranceMonths: tenant.arrearsToleranceMonths,
      },
    };
  }

  // R05 · Garantía (soporta monto específico por área)
  const requiredDepositCents = amenities.reduce(
    (max, a) => Math.max(max, policyOf(a.id).pricing.depositCents ?? 0),
    0,
  );
  if (requiredDepositCents > 0 && unit.depositBalanceCents < requiredDepositCents) {
    return {
      ok: false,
      code: REJECTION_CODES.DEPOSIT_INCOMPLETE,
      details: {
        balanceCents: unit.depositBalanceCents,
        requiredCents: requiredDepositCents,
      },
    };
  }

  // R06 · Horario, duración, pasos, turnos fijos y feriados
  const durationMinutes = (request.endsAt.getTime() - request.startsAt.getTime()) / 60_000;
  if (durationMinutes <= 0) {
    return {
      ok: false,
      code: REJECTION_CODES.OUTSIDE_SCHEDULE,
      details: { durationMinutes },
    };
  }

  const weekStart = tenant.frequencyWeekStart ?? 'MONDAY';
  const startLocal = getLocalDateParts(request.startsAt, timezone, weekStart);
  const endLocal = getLocalDateParts(request.endsAt, timezone, weekStart);
  const startMinutes = startLocal.hour * 60 + startLocal.minute;
  const endMinutes = endLocal.hour * 60 + endLocal.minute;
  const sameDay = startLocal.dayKey === endLocal.dayKey;
  const localDayName = getLocalDayName(startLocal);
  const localFullDayName = getLocalFullDayName(startLocal);
  const holiday = holidays?.find((h) => h.date === startLocal.dayKey);

  for (const amenity of amenities) {
    const policy = policyOf(amenity.id);

    if (
      policy.limits.minDurationMinutes !== null &&
      durationMinutes < policy.limits.minDurationMinutes
    ) {
      return {
        ok: false,
        code: REJECTION_CODES.DURATION_BELOW_MINIMUM,
        details: {
          amenityId: amenity.id,
          requestedMinutes: durationMinutes,
          minDurationMinutes: policy.limits.minDurationMinutes,
        },
      };
    }

    if (durationMinutes > policy.limits.maxDurationMinutes) {
      return {
        ok: false,
        code: REJECTION_CODES.DURATION_EXCEEDED,
        details: {
          amenityId: amenity.id,
          requestedMinutes: durationMinutes,
          maxDurationMinutes: policy.limits.maxDurationMinutes,
        },
      };
    }

    if (
      policy.schedule.durationStepMinutes !== null &&
      policy.schedule.durationStepMinutes > 0 &&
      durationMinutes % policy.schedule.durationStepMinutes !== 0
    ) {
      return {
        ok: false,
        code: REJECTION_CODES.INVALID_DURATION_STEP,
        details: {
          amenityId: amenity.id,
          requestedMinutes: durationMinutes,
          stepMinutes: policy.schedule.durationStepMinutes,
        },
      };
    }

    if (policy.schedule.fixedSlots && policy.schedule.fixedSlots.length > 0) {
      const matchedSlot = policy.schedule.fixedSlots.some((slot) => {
        const openMin = parseHhmmToMinutes(slot.open);
        const closeMin = parseHhmmToMinutes(slot.close);
        if (closeMin > openMin) {
          return sameDay && startMinutes === openMin && endMinutes === closeMin;
        }
        return policy.schedule.allowOvernight && !sameDay && startMinutes === openMin && endMinutes === closeMin;
      });
      if (!matchedSlot) {
        return {
          ok: false,
          code: REJECTION_CODES.INVALID_TIME_SLOT,
          details: { amenityId: amenity.id, fixedSlots: policy.schedule.fixedSlots },
        };
      }
    }

    if (holiday) {
      if (holiday.closed && !holiday.customHours) {
        return {
          ok: false,
          code: REJECTION_CODES.OUTSIDE_SCHEDULE,
          details: { amenityId: amenity.id, reason: 'HOLIDAY_CLOSED', holiday: holiday.name },
        };
      }
      if (holiday.customHours) {
        const holidayWindows = toWindows(holiday.customHours);
        if (
          !fitsWithinWindows(
            startMinutes,
            endMinutes,
            sameDay,
            policy.schedule.allowOvernight,
            holidayWindows,
          )
        ) {
          return {
            ok: false,
            code: REJECTION_CODES.OUTSIDE_SCHEDULE,
            details: { amenityId: amenity.id, reason: 'HOLIDAY_HOURS', holiday: holiday.name },
          };
        }
        continue;
      }
    }

    if (amenity.schedule !== null) {
      const rawWindow =
        amenity.schedule[localDayName] ??
        amenity.schedule[localFullDayName] ??
        amenity.schedule['all'];
      const windows = toWindows(rawWindow);
      if (
        !fitsWithinWindows(
          startMinutes,
          endMinutes,
          sameDay,
          policy.schedule.allowOvernight,
          windows,
        )
      ) {
        return {
          ok: false,
          code: REJECTION_CODES.OUTSIDE_SCHEDULE,
          details: { amenityId: amenity.id, day: localDayName },
        };
      }
    }
  }

  // R07 · Anticipación mínima y horizonte máximo
  const advanceMinutes = (request.startsAt.getTime() - now.getTime()) / 60_000;
  for (const amenity of amenities) {
    const policy = policyOf(amenity.id);
    if (advanceMinutes < policy.limits.minAdvanceMinutes) {
      return {
        ok: false,
        code: REJECTION_CODES.INSUFFICIENT_ADVANCE,
        details: {
          amenityId: amenity.id,
          advanceMinutes,
          requiredMinutes: policy.limits.minAdvanceMinutes,
        },
      };
    }
    if (
      policy.limits.maxAdvanceDays !== null &&
      advanceMinutes > policy.limits.maxAdvanceDays * 24 * 60
    ) {
      return {
        ok: false,
        code: REJECTION_CODES.ADVANCE_HORIZON_EXCEEDED,
        details: {
          amenityId: amenity.id,
          advanceDays: Math.floor(advanceMinutes / (24 * 60)),
          maxAdvanceDays: policy.limits.maxAdvanceDays,
        },
      };
    }
  }

  // R08 · Frecuencias (combinables), horas por día, reservas futuras activas, alcance UNIT/PERSON y pools
  for (const amenity of amenities) {
    const policy = policyOf(amenity.id);
    const poolKey = policy.limits.quotaPoolKey;
    const poolAmenityIds = new Set<string>([amenity.id]);
    if (poolKey) {
      const catalogSource = allTenantAmenities ?? amenities;
      for (const other of catalogSource) {
        if (other.reservationPolicy?.limits?.quotaPoolKey === poolKey) {
          poolAmenityIds.add(other.id);
        }
      }
    }

    const matchingScopeAndPool = existing.filter((res) => {
      if (!FREQUENCY_COUNTED_STATUSES.has(res.status)) return false;
      if (policy.limits.scope === 'PERSON') {
        if (res.personId !== person.id) return false;
      } else if (res.unitId !== unit.id) {
        return false;
      }
      return res.amenityIds.some((id) => poolAmenityIds.has(id));
    });

    for (const freq of policy.limits.frequencyRules) {
      const count = matchingScopeAndPool.filter((res) => {
        const resLocal = getLocalDateParts(res.startsAt, timezone, weekStart);
        if (freq.period === 'DAY') return resLocal.dayKey === startLocal.dayKey;
        if (freq.period === 'WEEK') return resLocal.weekKey === startLocal.weekKey;
        return resLocal.monthKey === startLocal.monthKey;
      }).length;

      if (count >= freq.max) {
        return {
          ok: false,
          code: REJECTION_CODES.FREQUENCY_LIMIT_REACHED,
          details: {
            amenityId: amenity.id,
            period: freq.period,
            max: freq.max,
            current: count,
            scope: policy.limits.scope,
            ...(poolKey ? { quotaPoolKey: poolKey } : {}),
          },
        };
      }
    }

    if (policy.limits.maxHoursPerDay !== null && policy.limits.maxHoursPerDay > 0) {
      const existingDayMinutes = matchingScopeAndPool
        .filter((res) => getLocalDateParts(res.startsAt, timezone, weekStart).dayKey === startLocal.dayKey)
        .reduce((sum, res) => sum + Math.max(0, (res.endsAt.getTime() - res.startsAt.getTime()) / 60_000), 0);
      if (existingDayMinutes + durationMinutes > policy.limits.maxHoursPerDay * 60) {
        return {
          ok: false,
          code: REJECTION_CODES.DAILY_HOURS_LIMIT_REACHED,
          details: {
            amenityId: amenity.id,
            existingMinutes: existingDayMinutes,
            requestedMinutes: durationMinutes,
            maxHoursPerDay: policy.limits.maxHoursPerDay,
          },
        };
      }
    }

    if (policy.limits.maxActiveFuture !== null && policy.limits.maxActiveFuture > 0) {
      const activeFutureCount = matchingScopeAndPool.filter(
        (res) => res.endsAt.getTime() > now.getTime(),
      ).length;
      if (activeFutureCount >= policy.limits.maxActiveFuture) {
        return {
          ok: false,
          code: REJECTION_CODES.MAX_ACTIVE_RESERVATIONS_REACHED,
          details: {
            amenityId: amenity.id,
            current: activeFutureCount,
            maxActiveFuture: policy.limits.maxActiveFuture,
          },
        };
      }
    }
  }

  // R09 · Disponibilidad (con buffer de rotación y exclusión mutua padre/hijo)
  for (const amenity of amenities) {
    if (amenity.mode === 'FREE_USE') {
      return {
        ok: false,
        code: REJECTION_CODES.AMENITY_NOT_RESERVABLE,
        details: { amenityId: amenity.id, amenityCode: amenity.code },
      };
    }

    const policy = policyOf(amenity.id);
    const exclusiveTargets = new Set<string>([
      amenity.id,
      ...(amenity.mutuallyExclusiveAmenityIds ?? []),
    ]);

    if (amenity.mode === 'EXCLUSIVE') {
      const overlapping = existing.filter(
        (res) =>
          OVERLAP_ACTIVE_STATUSES.has(res.status) &&
          res.amenityIds.some((id) => exclusiveTargets.has(id)) &&
          overlapsWithBuffer(
            request.startsAt,
            request.endsAt,
            res.startsAt,
            res.endsAt,
            policy.schedule.bufferMinutes,
          ),
      );
      if (overlapping.length > 0) {
        return {
          ok: false,
          code: REJECTION_CODES.SLOT_TAKEN,
          details: { amenityId: amenity.id },
        };
      }
    } else if (amenity.mode === 'SHARED') {
      const mutuallyBlocked =
        (amenity.mutuallyExclusiveAmenityIds ?? []).length > 0 &&
        existing.some(
          (res) =>
            OVERLAP_ACTIVE_STATUSES.has(res.status) &&
            res.amenityIds.some((id) => (amenity.mutuallyExclusiveAmenityIds ?? []).includes(id)) &&
            overlaps(request.startsAt, request.endsAt, res.startsAt, res.endsAt),
        );
      if (mutuallyBlocked) {
        return {
          ok: false,
          code: REJECTION_CODES.SLOT_TAKEN,
          details: { amenityId: amenity.id, reason: 'MUTUALLY_EXCLUSIVE' },
        };
      }
      const overlapping = existing.filter(
        (res) =>
          OVERLAP_ACTIVE_STATUSES.has(res.status) &&
          res.amenityIds.includes(amenity.id) &&
          overlaps(request.startsAt, request.endsAt, res.startsAt, res.endsAt),
      );
      const hasAdminBlock = overlapping.some((r) => r.status === 'ADMIN_BLOCK');
      if (hasAdminBlock) {
        return {
          ok: false,
          code: REJECTION_CODES.SLOT_TAKEN,
          details: { amenityId: amenity.id, reason: 'ADMIN_BLOCK' },
        };
      }
      const existingAttendees = peakSimultaneousAttendees(
        request.startsAt,
        request.endsAt,
        overlapping,
      );
      if (existingAttendees + request.declaredAttendees > amenity.capacity) {
        return {
          ok: false,
          code: REJECTION_CODES.CAPACITY_EXCEEDED,
          details: {
            amenityId: amenity.id,
            existingAttendees,
            requestedAttendees: request.declaredAttendees,
            capacity: amenity.capacity,
          },
        };
      }
    }
  }

  // Match exact combo once (used by both R10 capacityOverride and C03 cleaning combo price)
  const requestedAllKey = amenities
    .map((a) => a.id)
    .sort()
    .join('+');
  const exactAllCombo = combos.find((c) => [...c.amenityIds].sort().join('+') === requestedAllKey);

  // R10 · Aforo de la reserva
  if (exactAllCombo?.capacityOverride && exactAllCombo.capacityOverride > 0) {
    if (request.declaredAttendees > exactAllCombo.capacityOverride) {
      return {
        ok: false,
        code: REJECTION_CODES.CAPACITY_EXCEEDED,
        details: {
          comboId: exactAllCombo.id,
          requestedAttendees: request.declaredAttendees,
          capacity: exactAllCombo.capacityOverride,
        },
      };
    }
  } else {
    for (const amenity of amenities) {
      if (request.declaredAttendees > amenity.capacity) {
        return {
          ok: false,
          code: REJECTION_CODES.CAPACITY_EXCEEDED,
          details: {
            amenityId: amenity.id,
            requestedAttendees: request.declaredAttendees,
            capacity: amenity.capacity,
          },
        };
      }
    }
  }

  // Cobros: C01 (Invitados extra), C03 (Limpieza / Combo) y tarifas flexibles (RENTAL_FEE)
  const charges: ReservationCharge[] = [];

  const guestQuotaAmenity = amenities.find((a) => policyOf(a.id).pricing.guestQuotaMode !== 'NONE');
  if (guestQuotaAmenity) {
    const gPolicy = policyOf(guestQuotaAmenity.id).pricing;
    const baseGuests =
      gPolicy.guestQuotaMode === 'FIXED'
        ? (gPolicy.includedGuestsOverride ?? 0)
        : unit.unitType.includedGuests;
    const included = (gPolicy.includeHostInQuota ? 1 : 0) + baseGuests;
    const extras = Math.max(0, request.declaredAttendees - included);
    if (extras > 0) {
      charges.push({
        type: 'EXTRA_GUEST',
        amountCents: extras * gPolicy.extraGuestDeclaredCents,
        quantity: extras,
        description: `${extras} invitado(s) extra declarado(s)`,
      });
    }
  }

  // Split legacy/flat cleaning areas from explicit rental-pricing areas
  const legacyCleaningAmenities = amenities.filter((a) => {
    const p = policyOf(a.id).pricing;
    return a.cleaningFeeCents > 0 && p.model === 'FLAT' && p.unitAmountCents === a.cleaningFeeCents;
  });
  const customPricedAmenities = amenities.filter((a) => !legacyCleaningAmenities.includes(a));

  if (legacyCleaningAmenities.length > 0) {
    const targetKey = legacyCleaningAmenities
      .map((a) => a.id)
      .sort()
      .join('+');
    const matchedCombo = combos.find((c) => [...c.amenityIds].sort().join('+') === targetKey);

    if (matchedCombo) {
      charges.push({
        type: 'CLEANING',
        amountCents: matchedCombo.feeCents,
        comboId: matchedCombo.id,
        description: `Combo de limpieza (${legacyCleaningAmenities.map((a) => a.name).join(' + ')})`,
      });
    } else {
      const individualSum = legacyCleaningAmenities.reduce((sum, a) => sum + a.cleaningFeeCents, 0);
      charges.push({
        type: 'CLEANING',
        amountCents: individualSum,
        description: `Limpieza (${legacyCleaningAmenities.map((a) => a.name).join(', ')})`,
      });
    }
  }

  for (const amenity of customPricedAmenities) {
    const p = policyOf(amenity.id).pricing;
    if (p.model === 'FREE' || p.unitAmountCents <= 0) continue;
    let amountCents = 0;
    let description = `Tarifa de uso (${amenity.name})`;
    if (p.model === 'FLAT') {
      amountCents = p.unitAmountCents;
      description = `Tarifa fija (${amenity.name})`;
    } else if (p.model === 'HOURLY') {
      amountCents = Math.round((durationMinutes / 60) * p.unitAmountCents);
      description = `Tarifa por hora (${amenity.name}, ${(durationMinutes / 60).toFixed(2).replace(/\.00$/, '')} h)`;
    } else if (p.model === 'PER_SLOT') {
      amountCents = p.unitAmountCents;
      description = `Tarifa por turno (${amenity.name})`;
    } else if (p.model === 'PER_ATTENDEE') {
      amountCents = request.declaredAttendees * p.unitAmountCents;
      description = `Tarifa por asistente (${amenity.name} × ${request.declaredAttendees})`;
    }
    if (amountCents > 0) {
      charges.push({
        type: 'RENTAL_FEE',
        amountCents,
        description,
      });
    }
  }

  const totalCents = charges.reduce((sum, c) => sum + c.amountCents, 0);
  const requiresApproval = amenities.some(
    (a) => policyOf(a.id).pricing.paymentMode === 'APPROVAL_REQUIRED',
  );
  const hasBasePaidCharge = charges.some((c) => c.type === 'CLEANING' || c.type === 'RENTAL_FEE');
  const requiresPrepayment =
    hasBasePaidCharge &&
    amenities.some((a) => policyOf(a.id).pricing.paymentMode === 'PREPAID');

  const initialStatus = requiresApproval
    ? 'PENDING_APPROVAL'
    : requiresPrepayment
      ? 'PENDING_PAYMENT'
      : 'CONFIRMED';

  return {
    ok: true,
    charges,
    totalCents,
    initialStatus,
    effectiveRole,
  };
}
