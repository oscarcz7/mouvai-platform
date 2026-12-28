import { describe, expect, it } from 'vitest';
import { EXISTING_LOOKBACK_DAYS, existingWindowStart, isSlotOverlapViolation } from './reservations.service.js';

describe('WS7/O5: ventana de reservas existentes y mapeo de la restricción', () => {
  it('acota el inicio a 45 días antes de la fecha solicitada', () => {
    const start = new Date('2027-03-10T15:00:00Z');
    const w = existingWindowStart(start.toISOString())!;
    expect((start.getTime() - w.getTime()) / 86_400_000).toBe(EXISTING_LOOKBACK_DAYS);
  });

  it('rechaza fechas inválidas devolviendo null (sin filtro, comportamiento previo)', () => {
    expect(existingWindowStart('no-es-fecha')).toBeNull();
  });

  it('reconoce la violación de la restricción y no confunde otros errores', () => {
    expect(isSlotOverlapViolation(new Error('conflicting key value violates exclusion constraint "reservation_amenity_slots_no_overlap"'))).toBe(true);
    expect(isSlotOverlapViolation(new Error('deadlock detected'))).toBe(false);
    expect(isSlotOverlapViolation('otra cosa')).toBe(false);
  });
});
