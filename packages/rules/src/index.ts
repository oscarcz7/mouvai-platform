export * from './types.js';
export * from './timezone.js';
export * from './policy-resolver.js';
export * from './evaluate-reservation.js';

export interface ParkingOvertimeConfig {
  readonly freeMinutes: number;
  readonly overtimeFeeCentsPerHour: number;
  readonly rounding?: 'CEIL_HOUR' | 'EXACT_MINUTE' | string;
}

/**
 * Pure helper (C04) calculating visitor parking overtime charge in USD cents.
 */
export function calculateParkingOvertime(
  checkIn: Date,
  checkOut: Date,
  config: ParkingOvertimeConfig,
): { overtimeMinutes: number; billedHours: number; feeCents: number } {
  const elapsedMinutes = Math.max(0, Math.ceil((checkOut.getTime() - checkIn.getTime()) / 60_000));
  const overtimeMinutes = Math.max(0, elapsedMinutes - config.freeMinutes);
  if (overtimeMinutes === 0) {
    return { overtimeMinutes: 0, billedHours: 0, feeCents: 0 };
  }
  if (config.rounding === 'EXACT_MINUTE') {
    const billedHours = Number((overtimeMinutes / 60).toFixed(2));
    const feeCents = Math.round((overtimeMinutes * config.overtimeFeeCentsPerHour) / 60);
    return { overtimeMinutes, billedHours, feeCents };
  }
  const billedHours = Math.ceil(overtimeMinutes / 60);
  return {
    overtimeMinutes,
    billedHours,
    feeCents: billedHours * config.overtimeFeeCentsPerHour,
  };
}
