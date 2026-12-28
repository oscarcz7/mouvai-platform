import { afterEach, describe, expect, it } from 'vitest';
import { assertRequiredSecrets, collectSecretProblems, getDocumentDownloadSecret, getPassSigningSecret } from './secrets.js';

const KEYS = ['NODE_ENV', 'PASS_SIGNING_SECRET', 'DOCUMENT_DOWNLOAD_SECRET', 'JWT_SECRET', 'FIELD_ENCRYPTION_KEY', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) saved[k] = process.env[k];

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('secretos de firma', () => {
  it('en desarrollo usa un valor local por defecto', () => {
    process.env['NODE_ENV'] = 'test';
    delete process.env['PASS_SIGNING_SECRET'];
    expect(getPassSigningSecret().length).toBeGreaterThan(10);
    delete process.env['DOCUMENT_DOWNLOAD_SECRET'];
    expect(getDocumentDownloadSecret().length).toBeGreaterThan(10);
  });

  it('en producción rechaza secretos ausentes, cortos o por defecto', () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['PASS_SIGNING_SECRET'];
    expect(() => getPassSigningSecret()).toThrow(/PASS_SIGNING_SECRET/);
    process.env['PASS_SIGNING_SECRET'] = 'dev-mouvai-pass-signing-secret-change-me';
    expect(() => getPassSigningSecret()).toThrow();
    process.env['PASS_SIGNING_SECRET'] = 'corto';
    expect(() => getPassSigningSecret()).toThrow();
    delete process.env['DOCUMENT_DOWNLOAD_SECRET'];
    expect(() => getDocumentDownloadSecret()).toThrow(/DOCUMENT_DOWNLOAD_SECRET/);
  });

  it('en producción acepta secretos válidos y no cae a JWT_SECRET', () => {
    process.env['NODE_ENV'] = 'production';
    process.env['JWT_SECRET'] = 'x'.repeat(40);
    process.env['PASS_SIGNING_SECRET'] = 'p'.repeat(32);
    expect(getPassSigningSecret()).toBe('p'.repeat(32));
    delete process.env['DOCUMENT_DOWNLOAD_SECRET'];
    expect(() => assertRequiredSecrets()).toThrow(/DOCUMENT_DOWNLOAD_SECRET/);
    process.env['DOCUMENT_DOWNLOAD_SECRET'] = 'd'.repeat(32);
    process.env['FIELD_ENCRYPTION_KEY'] = Buffer.alloc(32, 7).toString('base64');
    process.env['DATABASE_URL'] = 'postgresql://app:x@localhost:5432/mouvai';
    expect(() => assertRequiredSecrets()).not.toThrow();
  });

  it('collectSecretProblems reporta cada secreto crítico faltante sin revelar valores', () => {
    const ok = {
      PASS_SIGNING_SECRET: 'p'.repeat(32),
      DOCUMENT_DOWNLOAD_SECRET: 'd'.repeat(32),
      JWT_SECRET: 'j'.repeat(32),
      FIELD_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      DATABASE_URL: 'postgresql://x',
    } as NodeJS.ProcessEnv;
    expect(collectSecretProblems(ok)).toEqual([]);
    const bad = collectSecretProblems({ ...ok, JWT_SECRET: 'cambiar-por-un-valor-largo-aleatorio', FIELD_ENCRYPTION_KEY: 'corta', DATABASE_URL: '' });
    expect(bad).toHaveLength(3);
    expect(bad.join(' ')).not.toContain('corta');
    expect(collectSecretProblems({ ...ok, FIELD_ENCRYPTION_KEY: '' })[0]).toMatch(/FIELD_ENCRYPTION_KEY/);
  });

  it('assertRequiredSecrets en producción falla si falta FIELD_ENCRYPTION_KEY o DATABASE_URL', () => {
    process.env['NODE_ENV'] = 'production';
    process.env['JWT_SECRET'] = 'x'.repeat(40);
    process.env['PASS_SIGNING_SECRET'] = 'p'.repeat(32);
    process.env['DOCUMENT_DOWNLOAD_SECRET'] = 'd'.repeat(32);
    delete process.env['FIELD_ENCRYPTION_KEY'];
    process.env['DATABASE_URL'] = 'postgresql://x';
    expect(() => assertRequiredSecrets()).toThrow(/FIELD_ENCRYPTION_KEY/);
    process.env['FIELD_ENCRYPTION_KEY'] = Buffer.alloc(32, 7).toString('base64');
    delete process.env['DATABASE_URL'];
    expect(() => assertRequiredSecrets()).toThrow(/DATABASE_URL/);
  });
});
