export interface PolicyFixedSlot {
  readonly label: string;
  readonly open: string; // HH:MM
  readonly close: string; // HH:MM
}

export interface PolicyFrequencyRule {
  readonly period: 'DAY' | 'WEEK' | 'MONTH';
  readonly max: number;
}

export type PolicyPricingModel = 'FREE' | 'FLAT' | 'HOURLY' | 'PER_SLOT' | 'PER_ATTENDEE';
export type PolicyPaymentMode = 'PREPAID' | 'POSTPAID_LEDGER' | 'APPROVAL_REQUIRED';
export type PolicyGuestQuotaMode = 'UNIT_TYPE' | 'FIXED' | 'NONE';
export type PolicyRefundHandling = 'NON_REFUNDABLE' | 'REFUNDABLE' | 'CREDIT';
export type PolicyPriceDecreaseHandling = 'CREDIT' | 'NO_REFUND';
export type PolicyLimitScope = 'UNIT' | 'PERSON';

/**
 * Partial, composable per-area (or tenant-default) reservation policy.
 * Any omitted field inherits from the building's `defaultReservationPolicy` and legacy fields.
 */
export interface AmenityReservationPolicy {
  readonly schedule?: {
    readonly allowOvernight?: boolean;
    readonly bufferMinutes?: number;
    readonly durationStepMinutes?: number | null;
    readonly fixedSlots?: PolicyFixedSlot[] | null;
  };
  readonly limits?: {
    readonly minDurationMinutes?: number | null;
    readonly maxDurationMinutes?: number | null;
    readonly minAdvanceMinutes?: number | null;
    readonly maxAdvanceDays?: number | null;
    readonly scope?: PolicyLimitScope;
    readonly frequencyRules?: PolicyFrequencyRule[] | null;
    readonly maxHoursPerDay?: number | null;
    readonly maxActiveFuture?: number | null;
    readonly quotaPoolKey?: string | null;
    readonly exemptFromArrears?: boolean;
  };
  readonly pricing?: {
    readonly model?: PolicyPricingModel;
    readonly unitAmountCents?: number;
    readonly paymentMode?: PolicyPaymentMode;
    readonly depositCents?: number | null;
    readonly guestQuotaMode?: PolicyGuestQuotaMode;
    readonly includedGuestsOverride?: number | null;
    readonly includeHostInQuota?: boolean;
    readonly extraGuestDeclaredCentsOverride?: number | null;
  };
  readonly cancel?: {
    readonly minHoursBefore?: number;
    readonly feeCents?: number;
    readonly refundPolicy?: PolicyRefundHandling;
  };
  readonly modify?: {
    readonly enabled?: boolean;
    readonly minHoursBefore?: number;
    readonly maxChangesPerReservation?: number;
    readonly priceDecreasePolicy?: PolicyPriceDecreaseHandling;
  };
}

/** Fully resolved effective policy for an amenity (zero optional ambiguity). */
export interface ResolvedAmenityPolicy {
  readonly schedule: {
    readonly allowOvernight: boolean;
    readonly bufferMinutes: number;
    readonly durationStepMinutes: number | null;
    readonly fixedSlots: PolicyFixedSlot[] | null;
  };
  readonly limits: {
    readonly minDurationMinutes: number | null;
    readonly maxDurationMinutes: number;
    readonly minAdvanceMinutes: number;
    readonly maxAdvanceDays: number | null;
    readonly scope: PolicyLimitScope;
    readonly frequencyRules: PolicyFrequencyRule[];
    readonly maxHoursPerDay: number | null;
    readonly maxActiveFuture: number | null;
    readonly quotaPoolKey: string | null;
    readonly exemptFromArrears: boolean;
  };
  readonly pricing: {
    readonly model: PolicyPricingModel;
    readonly unitAmountCents: number;
    readonly paymentMode: PolicyPaymentMode;
    readonly depositCents: number | null;
    readonly guestQuotaMode: PolicyGuestQuotaMode;
    readonly includedGuestsOverride: number | null;
    readonly includeHostInQuota: boolean;
    readonly extraGuestDeclaredCents: number;
  };
  readonly cancel: {
    readonly minHoursBefore: number;
    readonly feeCents: number;
    readonly refundPolicy: PolicyRefundHandling;
  };
  readonly modify: {
    readonly enabled: boolean;
    readonly minHoursBefore: number;
    readonly maxChangesPerReservation: number;
    readonly priceDecreasePolicy: PolicyPriceDecreaseHandling;
  };
}
