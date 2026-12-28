import { describe, expect, it, vi } from 'vitest';
import { withRetry } from './retry.js';

describe('withRetry', () => {
  it('devuelve el resultado en el primer intento sin esperar', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(withRetry(async () => 'ok', { attempts: 3, baseDelayMs: 10, sleep })).resolves.toBe('ok');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('reintenta con espera creciente hasta tener éxito (Neon despertando)', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi.fn().mockRejectedValueOnce(new Error('suspended')).mockRejectedValueOnce(new Error('suspended')).mockResolvedValue('up');
    await expect(withRetry(fn, { attempts: 4, baseDelayMs: 100, sleep })).resolves.toBe('up');
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
  });

  it('rechaza con el último error al agotar los intentos', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi.fn().mockRejectedValue(new Error('down'));
    await expect(withRetry(fn, { attempts: 3, baseDelayMs: 1, sleep })).rejects.toThrow('down');
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
