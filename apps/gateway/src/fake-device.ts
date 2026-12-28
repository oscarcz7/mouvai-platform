import { existsSync, readFileSync } from 'node:fs';
import type {
  AccessControlDevice,
  CredentialUpsertPayload,
  DeviceAccessEvent,
  DeviceStatus,
  FetchEventsOptions,
} from './device.interface.js';

export class FakeDevice implements AccessControlDevice {
  private readonly credentials = new Map<string, CredentialUpsertPayload>();
  private readonly prefix: string;
  public readonly openedDoors: number[] = [];
  private readonly events: DeviceAccessEvent[] = [];
  private serial = 0;
  /** Test hook: simulate an unreachable reader. */
  public online = true;

  constructor(
    private readonly readerCode: string,
    prefix = 'NX',
    /** Archivo JSONL opcional: cada línea simula un escaneo en el lector (ver `readScanFile`). */
    private readonly scanFile?: string,
  ) {
    this.prefix = prefix.toUpperCase();
  }

  private readonly scanSeen = new Map<number, Date>();

  /**
   * Pruebas sin hardware (GATEWAY_FAKE_SCAN_FILE): una línea JSON por escaneo,
   * `{"result":"GRANTED"|"DENIED","credentialCode":"...","employeeNo":"...","reader":"CODIGO","at":"ISO"}`.
   * `reader` es opcional (sin él lo ven todos los lectores). Las líneas inválidas se ignoran.
   */
  private readScanFile(): DeviceAccessEvent[] {
    if (!this.scanFile || !existsSync(this.scanFile)) return [];
    const out: DeviceAccessEvent[] = [];
    readFileSync(this.scanFile, 'utf8')
      .split('\n')
      .forEach((line, idx) => {
        if (!line.trim()) return;
        try {
          const j = JSON.parse(line) as Record<string, unknown>;
          if (j['result'] !== 'GRANTED' && j['result'] !== 'DENIED') return;
          if (typeof j['reader'] === 'string' && j['reader'] !== this.readerCode) return;
          let at = this.scanSeen.get(idx);
          if (!at) {
            const parsed = typeof j['at'] === 'string' ? new Date(j['at']) : new Date();
            at = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
            this.scanSeen.set(idx, at);
          }
          out.push({
            externalEventId: `scan-${this.readerCode}-${idx}`,
            result: j['result'],
            occurredAt: at,
            ...(typeof j['employeeNo'] === 'string' ? { employeeNo: j['employeeNo'] } : {}),
            ...(typeof j['credentialCode'] === 'string' ? { credentialCode: j['credentialCode'] } : {}),
            raw: { source: 'fake-scan-file' },
          });
        } catch {
          /* línea inválida: se ignora */
        }
      });
    return out;
  }

  private assertPrefix(employeeNo: string): void {
    if (!employeeNo.toUpperCase().startsWith(this.prefix)) {
      throw new Error(
        `Refusing to mutate employeeNo "${employeeNo}" without system prefix "${this.prefix}".`,
      );
    }
  }

  async upsertCredential(c: CredentialUpsertPayload): Promise<void> {
    this.assertPrefix(c.employeeNo);
    this.credentials.set(c.employeeNo, c);
    console.log(
      `[FakeDevice:${this.readerCode}] UPSERT employeeNo=${c.employeeNo} cardNo=${c.cardNo} valid=${c.validFrom.toISOString()}..${c.validTo.toISOString()}`,
    );
  }

  async revokeCredential(employeeNo: string): Promise<void> {
    this.assertPrefix(employeeNo);
    this.credentials.delete(employeeNo);
    console.log(`[FakeDevice:${this.readerCode}] REVOKE employeeNo=${employeeNo}`);
  }

  async openDoor(doorNo = 1): Promise<void> {
    this.openedDoors.push(doorNo);
    console.log(`[FakeDevice:${this.readerCode}] OPEN_DOOR doorNo=${doorNo}`);
  }

  async getStatus(): Promise<DeviceStatus> {
    if (!this.online) {
      return { online: false, error: 'simulated offline' };
    }
    return {
      online: true,
      firmware: 'FAKE-POC-1.0',
      userCount: this.credentials.size,
    };
  }

  /** Test hook: simula un evento de acceso del lector (como si alguien pasara el QR). */
  simulateEvent(e: {
    result: 'GRANTED' | 'DENIED';
    occurredAt?: Date;
    employeeNo?: string;
    credentialCode?: string;
    externalEventId?: string;
  }): DeviceAccessEvent {
    const ev: DeviceAccessEvent = {
      externalEventId: e.externalEventId ?? String(++this.serial),
      result: e.result,
      occurredAt: e.occurredAt ?? new Date(),
      ...(e.employeeNo ? { employeeNo: e.employeeNo } : {}),
      ...(e.credentialCode ? { credentialCode: e.credentialCode } : {}),
      raw: { source: 'fake' },
    };
    this.events.push(ev);
    return ev;
  }

  async fetchEvents(opts: FetchEventsOptions): Promise<DeviceAccessEvent[]> {
    if (!this.online) throw new Error('simulated offline');
    return [...this.events, ...this.readScanFile()]
      .filter((e) => e.occurredAt.getTime() >= opts.since.getTime())
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
      .slice(0, opts.limit ?? 100);
  }

  listLoadedEmployeeNos(): string[] {
    return Array.from(this.credentials.keys());
  }
}
