import { describe, expect, it } from 'vitest';
import { assertDemoCode } from './demo-data.js';

describe('demo-data: protección del edificio real', () => {
  it('acepta códigos demo y smoke-', () => {
    expect(() => assertDemoCode('demo')).not.toThrow();
    expect(() => assertDemoCode('demo-2')).not.toThrow();
    expect(() => assertDemoCode('smoke-ab12cd')).not.toThrow();
  });
  it('rechaza el edificio real y cualquier código que no sea de pruebas', () => {
    for (const c of ['noah', 'produccion', 'DEMO x', 'mi-demo', '']) {
      expect(() => assertDemoCode(c)).toThrow(/demostración/);
    }
  });
});
