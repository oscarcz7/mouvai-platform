import { describe, expect, it } from 'vitest';
import {
  encodeVisitQrPayload,
  generateEmployeeNo,
  generateNumericCardCode,
  parseScannedQrPayload,
  signPassToken,
  signVisitPassToken,
  verifyPassToken,
  verifyVisitPassToken,
} from './pass-token.js';

describe('pass-token & Hikvision credential helpers', () => {
  it('generates prefixed employeeNo within Hikvision 32-char limit', () => {
    const emp = generateEmployeeNo('NX');
    expect(emp.startsWith('NX')).toBe(true);
    expect(emp.length).toBeLessThanOrEqual(32);
    expect(/^[A-Z0-9]+$/.test(emp)).toBe(true);
  });

  it('generates numeric cardNo without leading zero', () => {
    for (let i = 0; i < 20; i++) {
      const code = generateNumericCardCode(10);
      expect(code).toMatch(/^[1-9]\d{9}$/);
    }
  });

  it('signs and verifies HMAC pass tokens and rejects tampered tokens', () => {
    const token = signPassToken({
      cid: '01950000-0000-7000-8000-000000000001',
      tid: '01950000-0000-7000-8000-000000000002',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const verified = verifyPassToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.cid).toBe('01950000-0000-7000-8000-000000000001');

    // Tamper payload
    const [, sig] = token.split('.');
    const tampered = `${Buffer.from('{"cid":"x","tid":"y","exp":9999999999}').toString('base64url')}.${sig}`;
    expect(verifyPassToken(tampered)).toBeNull();

    // Expired token is rejected
    const expired = signPassToken({
      cid: '01950000-0000-7000-8000-000000000001',
      tid: '01950000-0000-7000-8000-000000000002',
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    expect(verifyPassToken(expired)).toBeNull();
    expect(verifyPassToken(expired, Date.now(), { allowExpired: true })).not.toBeNull();
  });

  it('signs and verifies visit pass tokens without cross-accepting reservation tokens', () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const visitToken = signVisitPassToken({
      vid: '01950000-0000-7000-8000-000000000010',
      tid: '01950000-0000-7000-8000-000000000020',
      exp,
    });
    const resToken = signPassToken({
      cid: '01950000-0000-7000-8000-000000000030',
      tid: '01950000-0000-7000-8000-000000000020',
      exp,
    });

    const verifiedVisit = verifyVisitPassToken(visitToken);
    expect(verifiedVisit?.vid).toBe('01950000-0000-7000-8000-000000000010');
    expect(verifyPassToken(visitToken)).toBeNull();
    expect(verifyVisitPassToken(resToken)).toBeNull();

    const expiredVisit = signVisitPassToken({
      vid: '01950000-0000-7000-8000-000000000010',
      tid: '01950000-0000-7000-8000-000000000020',
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    expect(verifyVisitPassToken(expiredVisit)).toBeNull();
    expect(verifyVisitPassToken(expiredVisit, Date.now(), { allowExpired: true })?.vid).toBe(
      '01950000-0000-7000-8000-000000000010',
    );

    expect(parseScannedQrPayload(encodeVisitQrPayload(visitToken))).toEqual({
      kind: 'VISIT_TOKEN',
      token: visitToken,
    });
    expect(parseScannedQrPayload(`https://app.mouvai.com/passes/visit/${visitToken}`)).toEqual({
      kind: 'VISIT_TOKEN',
      token: visitToken,
    });
    expect(parseScannedQrPayload(`https://app.mouvai.com/passes/${resToken}`)).toEqual({
      kind: 'RESERVATION_TOKEN',
      token: resToken,
    });
    expect(parseScannedQrPayload('4829103847')).toEqual({
      kind: 'CREDENTIAL_CODE',
      code: '4829103847',
    });
  });
});
