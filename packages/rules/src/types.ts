import {
  type AmenityReservationPolicy,
  type OccupancyRecord,
  type OccupancyRole,
  type RejectionCode,
} from '@mouvai/domain';

export interface RuleTenantSettings {
  readonly depositRequiredCents: number;
  readonly arrearsToleranceMonths: number;
  readonly extraGuestDeclaredCents: number;
  readonly generalAdvanceHours: number;
  readonly shortNoticeAdvanceMinutes: number;
  /** Day on which weekly frequency quotas reset (default: MONDAY). */
  readonly frequencyWeekStart?: string;
  /**
   * ADR-0008: when true, an area with a cleaning charge is confirmed at once (QR issued) and the
   * charge is posted to the unit account. When false (default), the reservation waits for payment.
   */
  readonly confirmWithCleaningCharge?: boolean;
  /** Legacy tenant cancellation policy JSON (`{ minHoursBefore, cleaningFeeHandling }`). */
  readonly cancellationPolicy?: {
    readonly minHoursBefore?: number;
    readonly cleaningFeeHandling?: 'NON_REFUNDABLE' | 'REFUNDABLE' | 'CREDIT' | string;
  } | null;
  /** Spec 006b: Building-level default policy inherited by amenities unless overridden. */
  readonly defaultReservationPolicy?: AmenityReservationPolicy | null;
  /** Spec 006b: When true (default, Manual §10), active LONG_TERM_TENANT demotes OWNER_RESIDENT -> OWNER_LANDLORD. */
  readonly demoteOwnerWithLongTermTenant?: boolean;
}

export interface RuleUnitType {
  readonly code: string;
  readonly includedGuests: number;
}

export interface RuleAmenityScheduleWindow {
  readonly open: string;
  readonly close: string;
}

export type RuleAmenityDaySchedule = RuleAmenityScheduleWindow | RuleAmenityScheduleWindow[];

export interface RuleAmenity {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly capacity: number;
  readonly maxDurationMinutes: number;
  readonly schedule: Record<string, RuleAmenityDaySchedule> | null;
  readonly frequency: { readonly period: 'DAY' | 'WEEK' | 'MONTH'; readonly max: number } | null;
  readonly mode: 'SHARED' | 'EXCLUSIVE' | 'FREE_USE';
  readonly advancePolicy: 'GENERAL' | 'SHORT_NOTICE_ALLOWED';
  readonly appliesGuestQuota: boolean;
  readonly requiresDeposit: boolean;
  readonly cleaningFeeCents: number;
  /** Spec 006b: Per-area structured reservation policy overriding building defaults. */
  readonly reservationPolicy?: AmenityReservationPolicy | null;
  /** Spec 006b: Other amenity IDs mutually exclusive with this one (e.g. parent/child halls). */
  readonly mutuallyExclusiveAmenityIds?: string[];
}

export interface RuleAmenityAccessRule {
  readonly amenityId: string;
  readonly occupancyRole: OccupancyRole;
  readonly allowed: boolean;
}

export interface RuleCleaningCombo {
  readonly id: string;
  readonly amenityIds: string[];
  readonly feeCents: number;
  /** Spec 006b: Optional combined capacity override instead of min(amenity capacities). */
  readonly capacityOverride?: number | null;
}

export interface RuleExistingReservation {
  readonly id: string;
  readonly unitId: string;
  readonly personId?: string | null;
  readonly amenityIds: string[];
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly declaredAttendees: number;
  readonly status:
    | 'PENDING_APPROVAL'
    | 'PENDING_PAYMENT'
    | 'IN_REVIEW'
    | 'CONFIRMED'
    | 'CANCELLED'
    | 'EXPIRED'
    | 'COMPLETED'
    | 'ADMIN_BLOCK';
}

export interface RuleHoliday {
  /** YYYY-MM-DD in building timezone */
  readonly date: string;
  readonly name: string;
  /** When true, communal areas cannot be booked on this date unless customHours is provided. */
  readonly closed?: boolean;
  /** Optional override window(s) for all scheduled amenities on this holiday. */
  readonly customHours?: RuleAmenityDaySchedule | null;
}

export interface EvaluationInput {
  readonly now: Date;
  readonly timezone: string;
  readonly tenant: RuleTenantSettings;
  readonly person: {
    readonly id: string;
  };
  readonly unit: {
    readonly id: string;
    readonly unitType: RuleUnitType;
    readonly arrearsMonths: number;
    readonly depositBalanceCents: number;
    readonly suspendedUntil?: Date | null;
    readonly occupancies: OccupancyRecord[];
  };
  readonly amenities: RuleAmenity[];
  /** Optional full tenant amenity list used to resolve shared quotaPoolKey across areas. */
  readonly allTenantAmenities?: ReadonlyArray<{
    readonly id: string;
    readonly reservationPolicy?: AmenityReservationPolicy | null;
  }>;
  readonly accessRules: RuleAmenityAccessRule[];
  readonly combos: RuleCleaningCombo[];
  readonly holidays?: ReadonlyArray<RuleHoliday>;
  readonly request: {
    readonly startsAt: Date;
    readonly endsAt: Date;
    readonly declaredAttendees: number;
  };
  readonly existing: RuleExistingReservation[];
}

export interface ReservationCharge {
  readonly type: 'EXTRA_GUEST' | 'CLEANING' | 'RENTAL_FEE';
  readonly amountCents: number;
  readonly description: string;
  readonly quantity?: number;
  readonly comboId?: string;
}

export type EvaluationResult =
  | {
      readonly ok: true;
      readonly charges: ReservationCharge[];
      readonly totalCents: number;
      readonly initialStatus: 'CONFIRMED' | 'PENDING_PAYMENT' | 'PENDING_APPROVAL';
      readonly effectiveRole: OccupancyRole;
    }
  | {
      readonly ok: false;
      readonly code: RejectionCode;
      readonly details: Record<string, unknown>;
    };
