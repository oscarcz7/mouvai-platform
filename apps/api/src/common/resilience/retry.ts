/**
 * WS7/O7: reintentos con espera creciente para conexiones que pueden fallar mientras Neon despierta
 * del autosuspend (suele tardar 1-5 s). Sin dependencias para poder probarlo con relojes falsos.
 */
export interface RetryOptions {
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (attempt: number, error: unknown) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === options.attempts) break;
      options.onRetry?.(attempt, err);
      await sleep(options.baseDelayMs * attempt);
    }
  }
  throw lastError;
}
