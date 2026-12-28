import { describe, expect, it } from 'vitest';
import { resolveVisitLifecycle } from './visits.service.js';

const expectedAt = new Date('2026-12-21T15:00:00Z');
const base = { checkInAt: null, checkOutAt: null, expectedAt };
const at = (min: number) => new Date(expectedAt.getTime() + min * 60_000);

describe('resolveVisitLifecycle (V3/V5)', () => {
  it('acepta dentro de [expectedAt - margen, expectedAt + 24h]', () => {
    expect(resolveVisitLifecycle(base, at(-60), 60 * 60_000).status).toBe('PENDING');
    expect(resolveVisitLifecycle(base, at(24 * 60), 60 * 60_000).status).toBe('PENDING');
  });
  it('rechaza antes y después de la ventana', () => {
    expect(resolveVisitLifecycle(base, at(-61), 60 * 60_000).status).toBe('TOO_EARLY');
    expect(resolveVisitLifecycle(base, at(24 * 60 + 1), 60 * 60_000).status).toBe('EXPIRED');
  });
  it('el margen es configurable', () => {
    expect(resolveVisitLifecycle(base, at(-30), 15 * 60_000).status).toBe('TOO_EARLY');
    expect(resolveVisitLifecycle(base, at(-10), 15 * 60_000).status).toBe('PENDING');
  });
  it('cancelada, dentro y salida tienen prioridad sobre la ventana', () => {
    expect(resolveVisitLifecycle({ ...base, cancelledAt: at(-100) }, at(0)).status).toBe('CANCELLED');
    expect(resolveVisitLifecycle({ ...base, checkInAt: at(0) }, at(24 * 60 + 5)).status).toBe('CHECKED_IN');
    expect(resolveVisitLifecycle({ ...base, checkInAt: at(0), checkOutAt: at(30) }, at(40)).status).toBe('CHECKED_OUT');
  });
});
