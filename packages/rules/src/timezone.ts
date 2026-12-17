export interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dayOfWeek: number; // 1 = Monday ... 7 = Sunday
  readonly dayKey: string; // YYYY-MM-DD
  readonly monthKey: string; // YYYY-MM
  readonly weekKey: string; // Monday YYYY-MM-DD
}

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const WEEK_START_MAP: Record<string, number> = {
  MONDAY: 1,
  MON: 1,
  TUESDAY: 2,
  TUE: 2,
  WEDNESDAY: 3,
  WED: 3,
  THURSDAY: 4,
  THU: 4,
  FRIDAY: 5,
  FRI: 5,
  SATURDAY: 6,
  SAT: 6,
  SUNDAY: 7,
  SUN: 7,
};

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
const FULL_DAY_NAMES = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
] as const;

export function getLocalDateParts(
  date: Date,
  timezone: string,
  weekStart: string = 'MONDAY',
): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';

  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const dayOfWeek = WEEKDAY_MAP[get('weekday')] ?? 1;

  const pad = (n: number) => String(n).padStart(2, '0');
  const dayKey = `${year}-${pad(month)}-${pad(day)}`;
  const monthKey = `${year}-${pad(month)}`;

  // Compute start of the local calendar week according to tenant's configured weekStart
  const startDow = WEEK_START_MAP[weekStart.toUpperCase()] ?? 1;
  const offset = (dayOfWeek - startDow + 7) % 7;
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  utcDate.setUTCDate(utcDate.getUTCDate() - offset);
  const weekKey = `${utcDate.getUTCFullYear()}-${pad(utcDate.getUTCMonth() + 1)}-${pad(utcDate.getUTCDate())}`;

  return { year, month, day, hour, minute, dayOfWeek, dayKey, monthKey, weekKey };
}

export function getLocalDayName(parts: LocalDateParts): string {
  const idx = parts.dayOfWeek === 7 ? 0 : parts.dayOfWeek;
  return DAY_NAMES[idx] ?? 'MON';
}

export function getLocalFullDayName(parts: LocalDateParts): string {
  const idx = parts.dayOfWeek === 7 ? 0 : parts.dayOfWeek;
  return FULL_DAY_NAMES[idx] ?? 'MONDAY';
}

export function parseHhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Converts a wall-clock date (`YYYY-MM-DD`) and time (`HH:MM`) in an IANA timezone to a UTC Date.
 * Uses a two-pass offset adjustment so DST boundaries resolve accurately without external deps.
 */
export function zonedLocalToUtc(dateStr: string, timeStr: string, timezone: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, min] = timeStr.split(':').map(Number);
  if (!y || !m || !d || h === undefined || min === undefined) {
    return new Date(NaN);
  }
  const targetAsUtc = Date.UTC(y, m - 1, d, h, min, 0);
  const p1 = getLocalDateParts(new Date(targetAsUtc), timezone);
  const guess1 = targetAsUtc - (Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, 0) - targetAsUtc);
  const p2 = getLocalDateParts(new Date(guess1), timezone);
  const diff2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, 0) - targetAsUtc;
  return new Date(guess1 - diff2);
}
