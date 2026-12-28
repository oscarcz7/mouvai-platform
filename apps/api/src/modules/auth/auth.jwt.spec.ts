import jwt from 'jsonwebtoken';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from './auth.service.js';

describe('AuthService.verifyAccessToken (S4)', () => {
  const secret = 'test-secret-para-jwt-0123456789';
  let service: AuthService;

  beforeAll(() => {
    process.env['JWT_SECRET'] = secret;
    service = new AuthService(null as never, null as never, null as never, null as never);
  });

  const base = { sub: 'u1', email: 'a@b.c', role: 'ADMIN' };

  it('acepta un token HS256 full con sid', () => {
    const t = jwt.sign({ ...base, scope: 'full', sid: 's1' }, secret, { algorithm: 'HS256', expiresIn: 60 });
    expect(service.verifyAccessToken(t).sid).toBe('s1');
  });

  it('rechaza token full sin sid', () => {
    const t = jwt.sign({ ...base, scope: 'full' }, secret, { algorithm: 'HS256', expiresIn: 60 });
    expect(() => service.verifyAccessToken(t)).toThrow();
  });

  it('acepta token 2fa_setup sin sid', () => {
    const t = jwt.sign({ ...base, scope: '2fa_setup' }, secret, { algorithm: 'HS256', expiresIn: 60 });
    expect(service.verifyAccessToken(t).scope).toBe('2fa_setup');
  });

  it('rechaza algoritmo distinto de HS256, scope desconocido y firma ajena', () => {
    const hs512 = jwt.sign({ ...base, scope: 'full', sid: 's1' }, secret, { algorithm: 'HS512' });
    expect(() => service.verifyAccessToken(hs512)).toThrow();
    const odd = jwt.sign({ ...base, scope: 'root', sid: 's1' }, secret, { algorithm: 'HS256' });
    expect(() => service.verifyAccessToken(odd)).toThrow();
    const other = jwt.sign({ ...base, scope: 'full', sid: 's1' }, 'otro-secreto-distinto', { algorithm: 'HS256' });
    expect(() => service.verifyAccessToken(other)).toThrow();
  });
});
