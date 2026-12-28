import { describe, expect, it, vi } from 'vitest';
import { bodyLimitMiddleware } from './body-limit.js';

function run(path: string, headers: Record<string, string>, method = 'POST') {
  const next = vi.fn();
  const res = { code: 200, status(c: number) { res.code = c; return res; }, json: vi.fn() };
  bodyLimitMiddleware()({ method, path, headers }, res, next);
  return { next, res };
}

describe('límite de cuerpo por ruta (S6)', () => {
  it('acepta cuerpos pequeños en rutas normales', () => {
    expect(run('/auth/login', { 'content-length': '200' }).next).toHaveBeenCalled();
  });
  it('rechaza con 413 cuerpos grandes o sin longitud en rutas normales', () => {
    const big = run('/billing/ledger-entries', { 'content-length': String(5 * 1024 * 1024) });
    expect(big.res.code).toBe(413);
    expect(big.next).not.toHaveBeenCalled();
    expect(run('/units', { 'transfer-encoding': 'chunked' }).res.code).toBe(413);
  });
  it('permite cuerpos grandes solo en rutas de carga', () => {
    const h = { 'content-length': String(9 * 1024 * 1024) };
    expect(run('/documents', h).next).toHaveBeenCalled();
    expect(run('/documents/abc/replace', h).next).toHaveBeenCalled();
    expect(run('/billing/payment-proofs', h).next).toHaveBeenCalled();
  });
  it('no limita GET', () => {
    expect(run('/units', { 'content-length': '99999999' }, 'GET').next).toHaveBeenCalled();
  });
});
