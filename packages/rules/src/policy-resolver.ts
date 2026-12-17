import {
  REJECTION_CODES,
  type PolicyPriceDecreaseHandling,
  type PolicyRefundHandling,
  type ResolvedAmenityPolicy,
} from '@mouvai/domain';
import { type RuleAmenity, type RuleTenantSettings } from './types.js';

function normalizeRefundHandling(raw: unknown): PolicyRefundHandling | undefined {
  if (raw === 'NON_REFUNDABLE' || raw === 'REFUNDABLE' || raw === 'CREDIT') return raw;
  return undefined;
}

/**
 * Single source of truth for an amenity's effective reservation policy.
 * Precedence: amenity.reservationPolicy > legacy amenity columns > tenant.defaultReservationPolicy > legacy tenant settings.
 */
export function resolveAmenityPolicy(
  tenant: RuleTenantSettings,
  amenity: RuleAmenity,
): ResolvedAmenityPolicy {
  const tp = tenant.defaultReservationPolicy ?? undefined;
  const ap = amenity.reservationPolicy ?? undefined;

  const legacyMinAdvance =
    amenity.advancePolicy === 'SHORT_NOTICE_ALLOWED'
      ? tenant.shortNoticeAdvanceMinutes
      : tenant.generalAdvanceHours * 60;

  const legacyCancelMinHours =
    typeof tenant.cancellationPolicy?.minHoursBefore === 'number'
      ? tenant.cancellationPolicy.minHoursBefore
      : 0;
  const legacyRefundPolicy = normalizeRefundHandling(
    tenant.cancellationPolicy?.cleaningFeeHandling,
  );

  const cancelMinHoursBefore =
    ap?.cancel?.minHoursBefore ?? tp?.cancel?.minHoursBefore ?? legacyCancelMinHours;

  const frequencyRules =
    ap?.limits?.frequencyRules ??
    (amenity.frequency ? [amenity.frequency] : tp?.limits?.frequencyRules ?? []);

  const pricingModel =
    ap?.pricing?.model ?? tp?.pricing?.model ?? (amenity.cleaningFeeCents > 0 ? 'FLAT' : 'FREE');

  const unitAmountCents =
    ap?.pricing?.unitAmountCents ?? tp?.pricing?.unitAmountCents ?? amenity.cleaningFeeCents;

  const paymentMode =
    ap?.pricing?.paymentMode ??
    tp?.pricing?.paymentMode ??
    (tenant.confirmWithCleaningCharge ? 'POSTPAID_LEDGER' : 'PREPAID');

  const depositCents =
    ap?.pricing?.depositCents !== undefined
      ? ap.pricing.depositCents
      : amenity.requiresDeposit
        ? (tp?.pricing?.depositCents ?? tenant.depositRequiredCents)
        : null;

  const guestQuotaMode =
    ap?.pricing?.guestQuotaMode ??
    tp?.pricing?.guestQuotaMode ??
    (amenity.appliesGuestQuota ? 'UNIT_TYPE' : 'NONE');

  return {
    schedule: {
      allowOvernight: ap?.schedule?.allowOvernight ?? tp?.schedule?.allowOvernight ?? false,
      bufferMinutes: Math.max(0, ap?.schedule?.bufferMinutes ?? tp?.schedule?.bufferMinutes ?? 0),
      durationStepMinutes:
        ap?.schedule?.durationStepMinutes !== undefined
          ? ap.schedule.durationStepMinutes
          : (tp?.schedule?.durationStepMinutes ?? null),
      fixedSlots:
        ap?.schedule?.fixedSlots !== undefined
          ? ap.schedule.fixedSlots
          : (tp?.schedule?.fixedSlots ?? null),
    },
    limits: {
      minDurationMinutes:
        ap?.limits?.minDurationMinutes !== undefined
          ? ap.limits.minDurationMinutes
          : (tp?.limits?.minDurationMinutes ?? null),
      maxDurationMinutes:
        ap?.limits?.maxDurationMinutes ?? amenity.maxDurationMinutes,
      minAdvanceMinutes:
        ap?.limits?.minAdvanceMinutes !== undefined && ap.limits.minAdvanceMinutes !== null
          ? ap.limits.minAdvanceMinutes
          : tp?.limits?.minAdvanceMinutes !== undefined && tp.limits.minAdvanceMinutes !== null
            ? tp.limits.minAdvanceMinutes
            : legacyMinAdvance,
      maxAdvanceDays:
        ap?.limits?.maxAdvanceDays !== undefined
          ? ap.limits.maxAdvanceDays
          : (tp?.limits?.maxAdvanceDays ?? null),
      scope: ap?.limits?.scope ?? tp?.limits?.scope ?? 'UNIT',
      frequencyRules: [...frequencyRules],
      maxHoursPerDay:
        ap?.limits?.maxHoursPerDay !== undefined
          ? ap.limits.maxHoursPerDay
          : (tp?.limits?.maxHoursPerDay ?? null),
      maxActiveFuture:
        ap?.limits?.maxActiveFuture !== undefined
          ? ap.limits.maxActiveFuture
          : (tp?.limits?.maxActiveFuture ?? null),
      quotaPoolKey:
        ap?.limits?.quotaPoolKey !== undefined
          ? ap.limits.quotaPoolKey
          : (tp?.limits?.quotaPoolKey ?? null),
      exemptFromArrears:
        ap?.limits?.exemptFromArrears ?? tp?.limits?.exemptFromArrears ?? false,
    },
    pricing: {
      model: pricingModel,
      unitAmountCents: Math.max(0, unitAmountCents),
      paymentMode,
      depositCents: depositCents !== null && depositCents > 0 ? depositCents : null,
      guestQuotaMode,
      includedGuestsOverride:
        ap?.pricing?.includedGuestsOverride !== undefined
          ? ap.pricing.includedGuestsOverride
          : (tp?.pricing?.includedGuestsOverride ?? null),
      includeHostInQuota:
        ap?.pricing?.includeHostInQuota ?? tp?.pricing?.includeHostInQuota ?? true,
      extraGuestDeclaredCents:
        ap?.pricing?.extraGuestDeclaredCentsOverride ??
        tp?.pricing?.extraGuestDeclaredCentsOverride ??
        tenant.extraGuestDeclaredCents,
    },
    cancel: {
      minHoursBefore: Math.max(0, cancelMinHoursBefore),
      feeCents: Math.max(0, ap?.cancel?.feeCents ?? tp?.cancel?.feeCents ?? 0),
      refundPolicy:
        ap?.cancel?.refundPolicy ??
        tp?.cancel?.refundPolicy ??
        legacyRefundPolicy ??
        'NON_REFUNDABLE',
    },
    modify: {
      enabled: ap?.modify?.enabled ?? tp?.modify?.enabled ?? true,
      minHoursBefore: Math.max(
        0,
        ap?.modify?.minHoursBefore ?? tp?.modify?.minHoursBefore ?? cancelMinHoursBefore,
      ),
      maxChangesPerReservation: Math.max(
        0,
        ap?.modify?.maxChangesPerReservation ?? tp?.modify?.maxChangesPerReservation ?? 1,
      ),
      priceDecreasePolicy:
        ap?.modify?.priceDecreasePolicy ?? tp?.modify?.priceDecreasePolicy ?? 'CREDIT',
    },
  };
}

export interface CancellationEvaluationResult {
  readonly ok: boolean;
  readonly code?: 'CANCELLATION_TOO_LATE';
  readonly outsidePolicy: boolean;
  readonly minHoursBefore: number;
  readonly lateFeeCents: number;
  readonly refundPolicy: PolicyRefundHandling;
}

/**
 * Pure cancellation evaluator (Spec 006b).
 * - Inside window: free cancellation.
 * - Outside window with `feeCents > 0`: allowed with late fee (admin may waive in service with audit).
 * - Outside window with `feeCents === 0`: resident is blocked (`CANCELLATION_TOO_LATE`); admin may override.
 */
export function evaluateCancellation(input: {
  readonly now: Date;
  readonly reservationStartsAt: Date;
  readonly policies: ReadonlyArray<ResolvedAmenityPolicy>;
  readonly actorIsAdmin: boolean;
}): CancellationEvaluationResult {
  const minHoursBefore = input.policies.reduce(
    (max, p) => Math.max(max, p.cancel.minHoursBefore),
    0,
  );
  const configuredLateFee = input.policies.reduce(
    (max, p) => Math.max(max, p.cancel.feeCents),
    0,
  );
  const refundPolicy: PolicyRefundHandling = input.policies.some(
    (p) => p.cancel.refundPolicy === 'NON_REFUNDABLE',
  )
    ? 'NON_REFUNDABLE'
    : input.policies.some((p) => p.cancel.refundPolicy === 'CREDIT')
      ? 'CREDIT'
      : 'REFUNDABLE';

  const hoursLeft = (input.reservationStartsAt.getTime() - input.now.getTime()) / 3_600_000;
  const isLate = minHoursBefore > 0 && hoursLeft < minHoursBefore;

  if (!isLate) {
    return {
      ok: true,
      outsidePolicy: false,
      minHoursBefore,
      lateFeeCents: 0,
      refundPolicy,
    };
  }

  if (configuredLateFee > 0) {
    return {
      ok: true,
      outsidePolicy: true,
      minHoursBefore,
      lateFeeCents: configuredLateFee,
      refundPolicy,
    };
  }

  if (!input.actorIsAdmin) {
    return {
      ok: false,
      code: 'CANCELLATION_TOO_LATE',
      outsidePolicy: true,
      minHoursBefore,
      lateFeeCents: 0,
      refundPolicy,
    };
  }

  return {
    ok: true,
    outsidePolicy: true,
    minHoursBefore,
    lateFeeCents: 0,
    refundPolicy,
  };
}

export interface ModificationEvaluationResult {
  readonly ok: boolean;
  readonly code?:
    | typeof REJECTION_CODES.MODIFICATION_DISABLED
    | typeof REJECTION_CODES.MODIFICATION_TOO_LATE
    | typeof REJECTION_CODES.MODIFICATION_LIMIT_REACHED;
  readonly outsidePolicy: boolean;
  readonly minHoursBefore: number;
  readonly maxChangesPerReservation: number;
  readonly priceDecreasePolicy: PolicyPriceDecreaseHandling;
}

/**
 * Pure modification evaluator (Spec 006b).
 * Enforces enabled flag, max changes per reservation, and minimum advance window on the ORIGINAL start time.
 */
export function evaluateModification(input: {
  readonly now: Date;
  readonly reservationStartsAt: Date;
  readonly changeCount: number;
  readonly policies: ReadonlyArray<ResolvedAmenityPolicy>;
  readonly actorIsAdmin: boolean;
}): ModificationEvaluationResult {
  const enabled = input.policies.every((p) => p.modify.enabled);
  const minHoursBefore = input.policies.reduce(
    (max, p) => Math.max(max, p.modify.minHoursBefore),
    0,
  );
  const maxChangesPerReservation =
    input.policies.length > 0
      ? Math.min(...input.policies.map((p) => p.modify.maxChangesPerReservation))
      : 1;
  const priceDecreasePolicy: PolicyPriceDecreaseHandling = input.policies.some(
    (p) => p.modify.priceDecreasePolicy === 'NO_REFUND',
  )
    ? 'NO_REFUND'
    : 'CREDIT';

  const hoursLeft = (input.reservationStartsAt.getTime() - input.now.getTime()) / 3_600_000;
  const isLate = minHoursBefore > 0 && hoursLeft < minHoursBefore;
  const limitReached = input.changeCount >= maxChangesPerReservation;

  if (!enabled && !input.actorIsAdmin) {
    return {
      ok: false,
      code: REJECTION_CODES.MODIFICATION_DISABLED,
      outsidePolicy: true,
      minHoursBefore,
      maxChangesPerReservation,
      priceDecreasePolicy,
    };
  }
  if (limitReached && !input.actorIsAdmin) {
    return {
      ok: false,
      code: REJECTION_CODES.MODIFICATION_LIMIT_REACHED,
      outsidePolicy: true,
      minHoursBefore,
      maxChangesPerReservation,
      priceDecreasePolicy,
    };
  }
  if (isLate && !input.actorIsAdmin) {
    return {
      ok: false,
      code: REJECTION_CODES.MODIFICATION_TOO_LATE,
      outsidePolicy: true,
      minHoursBefore,
      maxChangesPerReservation,
      priceDecreasePolicy,
    };
  }

  return {
    ok: true,
    outsidePolicy: !enabled || limitReached || isLate,
    minHoursBefore,
    maxChangesPerReservation,
    priceDecreasePolicy,
  };
}

/**
 * Generates the building's Manual Addendum in Markdown directly from resolved policies
 * so the printed/WhatsApp rules and the engine can never drift out of sync.
 */
export function formatBuildingPolicyAddendum(
  buildingName: string,
  items: ReadonlyArray<{ readonly amenity: RuleAmenity; readonly policy: ResolvedAmenityPolicy }>,
): string {
  const usd = (c: number) => `USD ${(c / 100).toFixed(2)}`;
  const periodLabel: Record<'DAY' | 'WEEK' | 'MONTH', string> = {
    DAY: 'día',
    WEEK: 'semana',
    MONTH: 'mes',
  };
  const pricingLabel: Record<ResolvedAmenityPolicy['pricing']['model'], string> = {
    FREE: 'Sin costo',
    FLAT: 'Tarifa fija',
    HOURLY: 'Por hora',
    PER_SLOT: 'Por turno',
    PER_ATTENDEE: 'Por asistente',
  };

  const lines: string[] = [
    `# Addendum de políticas de reserva — ${buildingName}`,
    '',
    'Documento generado automáticamente a partir de la configuración vigente del edificio.',
    '',
    '| Área | Duración (mín / máx) | Usos / Horas día | Anticipación | Tarifa | Cancelación | Modificación |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const { amenity, policy } of items) {
    const durMin = policy.limits.minDurationMinutes ? `${policy.limits.minDurationMinutes} min` : '—';
    const durMax = `${policy.limits.maxDurationMinutes} min`;
    const freq =
      policy.limits.frequencyRules.length > 0
        ? policy.limits.frequencyRules.map((f) => `${f.max}/${periodLabel[f.period]}`).join(', ')
        : 'Libre';
    const hrs = policy.limits.maxHoursPerDay ? ` · máx ${policy.limits.maxHoursPerDay} h/día` : '';
    const advMin =
      policy.limits.minAdvanceMinutes >= 60 && policy.limits.minAdvanceMinutes % 60 === 0
        ? `${policy.limits.minAdvanceMinutes / 60} h`
        : `${policy.limits.minAdvanceMinutes} min`;
    const advMax = policy.limits.maxAdvanceDays ? ` (máx ${policy.limits.maxAdvanceDays} d)` : '';
    const price =
      policy.pricing.model === 'FREE' || policy.pricing.unitAmountCents === 0
        ? 'Gratis'
        : `${pricingLabel[policy.pricing.model]} ${usd(policy.pricing.unitAmountCents)}`;
    const cancel =
      policy.cancel.minHoursBefore > 0
        ? `${policy.cancel.minHoursBefore} h${policy.cancel.feeCents > 0 ? ` · tardía ${usd(policy.cancel.feeCents)}` : ''}`
        : 'Libre';
    const modify = !policy.modify.enabled
      ? 'No permitida'
      : `${policy.modify.minHoursBefore} h · máx ${policy.modify.maxChangesPerReservation}`;

    lines.push(
      `| ${amenity.name} | ${durMin} / ${durMax} | ${freq}${hrs} | ${advMin}${advMax} | ${price} | ${cancel} | ${modify} |`,
    );
  }

  return lines.join('\n');
}
