import { mkdtempSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { FakeDevice } from './fake-device.js';

describe('FakeDevice con archivo de escaneos (pruebas sin hardware)', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fakescan-')), 'scans.jsonl');
  const since = new Date('2026-01-01T00:00:00Z');

  it('convierte líneas JSON en eventos, filtra por lector e ignora líneas inválidas', async () => {
    writeFileSync(file, '');
    const dev = new FakeDevice('R1', 'NX', file);
    expect(await dev.fetchEvents({ since })).toEqual([]);
    appendFileSync(file, JSON.stringify({ result: 'GRANTED', credentialCode: '123', at: '2026-12-01T10:00:00Z' }) + '\n');
    appendFileSync(file, 'no es json\n');
    appendFileSync(file, JSON.stringify({ result: 'DENIED', reader: 'OTRO', credentialCode: '9' }) + '\n');
    appendFileSync(file, JSON.stringify({ result: 'TAL', credentialCode: '9' }) + '\n');
    const evs = await dev.fetchEvents({ since });
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ result: 'GRANTED', credentialCode: '123', externalEventId: 'scan-R1-0' });
    const again = await dev.fetchEvents({ since });
    expect(again[0]!.externalEventId).toBe(evs[0]!.externalEventId);
    expect(again[0]!.occurredAt.getTime()).toBe(evs[0]!.occurredAt.getTime());
  });

  it('sin archivo configurado no genera eventos y loadConfig lee GATEWAY_FAKE_SCAN_FILE', async () => {
    expect(await new FakeDevice('R1').fetchEvents({ since })).toEqual([]);
    const base = { GATEWAY_API_TOKEN: 't', GATEWAY_MODE: 'fake' };
    expect(loadConfig(base).fakeScanFile).toBeUndefined();
    expect(loadConfig({ ...base, GATEWAY_FAKE_SCAN_FILE: '/x/s.jsonl' }).fakeScanFile).toBe('/x/s.jsonl');
  });
});
