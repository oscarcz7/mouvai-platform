import { describe, expect, it, vi } from 'vitest';
import {
  createRateLimitMiddleware,
  DEFAULT_RATE_LIMIT_RULES,
  FixedWindowLimiter,
  PostgresRateLimitStore,
} from './rate-limit.js';

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(n: string, v: string) {
      res.headers[n] = v;
    },
    json(b: unknown) {
      res.body = b;
    },
  };
  return res;
}

describe('rate limit', () => {
  it('allows up to the limit then blocks until the window resets', () => {
    const l = new FixedWindowLimiter();
    expect(l.hit('k', 2, 1000, 0)).toBe(0);
    expect(l.hit('k', 2, 1000, 10)).toBe(0);
    expect(l.hit('k', 2, 1000, 20)).toBeGreaterThan(0);
    expect(l.hit('k', 2, 1000, 1001)).toBe(0);
  });

  it('returns 429 only on matching routes and keys by IP', () => {
    const mw = createRateLimitMiddleware([{ pattern: /^\/auth\/login$/, limit: 1, windowMs: 60_000 }]);
    const next = vi.fn();
    mw({ ip: '1.1.1.1', method: 'POST', path: '/auth/login' }, fakeRes(), next);
    const blocked = fakeRes();
    mw({ ip: '1.1.1.1', method: 'POST', path: '/auth/login' }, blocked, next);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['Retry-After']).toBeDefined();
    mw({ ip: '2.2.2.2', method: 'POST', path: '/auth/login' }, fakeRes(), next);
    mw({ ip: '1.1.1.1', method: 'GET', path: '/units' }, fakeRes(), next);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('limita el login por email aunque cambie la IP', () => {
    const mw = createRateLimitMiddleware([
      {
        pattern: /^\/auth\/login$/,
        limit: 100,
        windowMs: 60_000,
        identity: {
          limit: 2,
          windowMs: 60_000,
          key: (r) => ((r.body as { email?: string } | undefined)?.email ?? null),
        },
      },
    ]);
    const next = vi.fn();
    const body = { email: 'a@b.c' };
    mw({ ip: '1.1.1.1', method: 'POST', path: '/auth/login', body }, fakeRes(), next);
    mw({ ip: '2.2.2.2', method: 'POST', path: '/auth/login', body }, fakeRes(), next);
    const blocked = fakeRes();
    mw({ ip: '3.3.3.3', method: 'POST', path: '/auth/login', body }, blocked, next);
    expect(blocked.statusCode).toBe(429);
    const other = fakeRes();
    mw({ ip: '3.3.3.3', method: 'POST', path: '/auth/login', body: { email: 'x@y.z' } }, other, next);
    expect(other.statusCode).toBe(200);
  });

  it('incluye /visits/passes/ en las reglas por defecto', () => {
    expect(DEFAULT_RATE_LIMIT_RULES.some((r) => r.pattern.test('/visits/passes/abc'))).toBe(true);
  });

  it('almacén Postgres: bloquea sobre el límite y degrada a memoria si la base falla', async () => {
    let count = 0;
    const db = {
      $queryRawUnsafe: vi.fn(async () => [{ count: ++count, wait_seconds: 30 }]),
      $executeRawUnsafe: vi.fn(async () => 0),
    };
    const store = new PostgresRateLimitStore(db as never);
    expect(await store.hit('k', 2, 1000)).toBe(0);
    expect(await store.hit('k', 2, 1000)).toBe(0);
    expect(await store.hit('k', 2, 1000)).toBe(30);
    const broken = new PostgresRateLimitStore({
      $queryRawUnsafe: vi.fn(async () => {
        throw new Error('db down');
      }),
      $executeRawUnsafe: vi.fn(),
    } as never);
    expect(await broken.hit('k', 1, 1000)).toBe(0);
    expect(await broken.hit('k', 1, 1000)).toBeGreaterThan(0);
  });

  it('no se esquiva el límite con barra final ni mayúsculas en la ruta', () => {
    const mw = createRateLimitMiddleware([{ pattern: /^\/auth\/login$/, limit: 1, windowMs: 60_000 }]);
    const next = vi.fn();
    mw({ ip: '9.9.9.9', method: 'POST', path: '/auth/login' }, fakeRes(), next);
    for (const path of ['/auth/login/', '/AUTH/Login', '/auth//login/']) {
      const res = fakeRes();
      mw({ ip: '9.9.9.9', method: 'POST', path }, res, next);
      expect(res.statusCode, path).toBe(429);
    }
    const ok = fakeRes();
    mw({ ip: '9.9.9.9', method: 'POST', path: '/health' }, ok, next);
    expect(ok.statusCode).toBe(200);
  });
});
