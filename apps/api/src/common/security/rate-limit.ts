import { createHash } from 'node:crypto';

/**
 * Minimal fixed-window, in-memory rate limiter (per instance). It is a first line of defence
 * against credential stuffing / token guessing; per-account lockout and Cloud Armor/WAF
 * remain the global controls when running several Cloud Run instances.
 */
interface Req {
  ip?: string;
  method: string;
  path: string;
  body?: unknown;
}
interface Res {
  status(code: number): Res;
  setHeader(name: string, value: string): void;
  json(body: unknown): void;
}

export interface RateLimitRule {
  /** Matches req.path (method-agnostic). */
  pattern: RegExp;
  limit: number;
  windowMs: number;
  /**
   * Límite adicional por identidad (p. ej. email en el login). Devuelve la clave o null si no aplica.
   * Se evalúa además del límite por IP.
   */
  identity?: { limit: number; windowMs: number; key: (req: Req) => string | null };
}

/** Almacén de contadores. `hit` devuelve segundos de espera, o 0 si se permite. */
export interface RateLimitStore {
  hit(key: string, limit: number, windowMs: number): number | Promise<number>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  constructor(private readonly limiter = new FixedWindowLimiter()) {}
  hit(key: string, limit: number, windowMs: number): number {
    return this.limiter.hit(key, limit, windowMs);
  }
}

interface SqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/**
 * Almacén compartido entre instancias (tabla `rate_limit_buckets`). Si la base falla, degrada al
 * contador en memoria para no bloquear el servicio (fail-open con límite por instancia).
 */
export class PostgresRateLimitStore implements RateLimitStore {
  private hits = 0;
  constructor(
    private readonly db: SqlClient,
    private readonly fallback: RateLimitStore = new MemoryRateLimitStore(),
  ) {}

  async hit(key: string, limit: number, windowMs: number): Promise<number> {
    try {
      const rows = await this.db.$queryRawUnsafe<Array<{ count: number; wait_seconds: number }>>(
        `INSERT INTO rate_limit_buckets AS b ("key", "count", "reset_at")
         VALUES ($1, 1, now() + ($2::int * interval '1 millisecond'))
         ON CONFLICT ("key") DO UPDATE SET
           "count" = CASE WHEN b."reset_at" <= now() THEN 1 ELSE b."count" + 1 END,
           "reset_at" = CASE WHEN b."reset_at" <= now() THEN now() + ($2::int * interval '1 millisecond') ELSE b."reset_at" END
         RETURNING "count", CEIL(EXTRACT(EPOCH FROM (b."reset_at" - now())))::int AS wait_seconds`,
        key,
        windowMs,
      );
      this.hits += 1;
      if (this.hits % 200 === 0) {
        void this.db
          .$executeRawUnsafe(`DELETE FROM rate_limit_buckets WHERE "reset_at" < now() - interval '1 hour'`)
          .catch(() => undefined);
      }
      const row = rows[0];
      if (!row) return 0;
      return Number(row.count) > limit ? Math.max(1, Number(row.wait_seconds)) : 0;
    } catch {
      return this.fallback.hit(key, limit, windowMs);
    }
  }
}

export class FixedWindowLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = 0;

  constructor(private readonly maxKeys = 50_000) {}

  /** Returns seconds to wait, or 0 if allowed. */
  hit(key: string, limit: number, windowMs: number, now = Date.now()): number {
    this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size >= this.maxKeys) this.buckets.clear();
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return 0;
    }
    bucket.count += 1;
    if (bucket.count > limit) return Math.ceil((bucket.resetAt - now) / 1000);
    return 0;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
  }
}

function bodyEmailKey(req: Req): string | null {
  const body = req.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email ? createHash('sha256').update(email).digest('hex').slice(0, 32) : null;
}

export const DEFAULT_RATE_LIMIT_RULES: RateLimitRule[] = [
  {
    pattern: /^\/auth\/login$/,
    limit: 10,
    windowMs: 60_000,
    identity: { limit: 8, windowMs: 15 * 60_000, key: bodyEmailKey },
  },
  { pattern: /^\/auth\/(forgot-password|reset-password|accept-invite)$/, limit: 5, windowMs: 60_000 },
  { pattern: /^\/auth\/2fa\/(setup|confirm)$/, limit: 10, windowMs: 60_000 },
  { pattern: /^\/auth\/refresh$/, limit: 60, windowMs: 60_000 },
  { pattern: /^\/access\/passes\//, limit: 60, windowMs: 60_000 },
  { pattern: /^\/visits\/passes\//, limit: 60, windowMs: 60_000 },
  { pattern: /^\/access\/gateway\//, limit: 600, windowMs: 60_000 },
  { pattern: /^\/webhooks\/whatsapp$/, limit: 600, windowMs: 60_000 },
];

export function normalizeRatePath(path: string): string {
  const lower = path.toLowerCase().replace(/\/{2,}/g, '/');
  return lower.length > 1 ? lower.replace(/\/+$/, '') || '/' : lower;
}

export function createRateLimitMiddleware(
  rules: RateLimitRule[] = DEFAULT_RATE_LIMIT_RULES,
  store: RateLimitStore | FixedWindowLimiter = new MemoryRateLimitStore(),
) {
  const backing: RateLimitStore = store instanceof FixedWindowLimiter ? new MemoryRateLimitStore(store) : store;
  return (req: Req, res: Res, next: () => void): void => {
    if (req.method === 'OPTIONS') return next();
    // Express enruta sin distinguir mayúsculas ni barra final: normalizamos para que
    // `/Auth/Login/` no esquive el límite de `/auth/login`.
    const path = normalizeRatePath(req.path);
    const ruleIndex = rules.findIndex((r) => r.pattern.test(path));
    if (ruleIndex === -1) return next();
    const rule = rules[ruleIndex]!;
    const deny = (retryAfter: number): void => {
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        code: 'RATE_LIMITED',
        message: 'Demasiadas solicitudes. Intenta nuevamente en unos momentos.',
      });
    };
    const then = (v: number | Promise<number>, fn: (n: number) => void): void => {
      if (typeof v === 'number') fn(v);
      else v.then(fn, () => next());
    };
    const checkIdentity = (): void => {
      const idKey = rule.identity?.key(req);
      if (!rule.identity || !idKey) return next();
      then(backing.hit(`${ruleIndex}:id:${idKey}`, rule.identity.limit, rule.identity.windowMs), (w) =>
        w > 0 ? deny(w) : next(),
      );
    };
    then(backing.hit(`${ruleIndex}:${req.ip ?? 'unknown'}`, rule.limit, rule.windowMs), (w) =>
      w > 0 ? deny(w) : checkIdentity(),
    );
  };
}
