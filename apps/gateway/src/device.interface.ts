export interface CredentialUpsertPayload {
  employeeNo: string;
  cardNo: string;
  name?: string;
  validFrom: Date;
  validTo: Date;
  doorNo?: number;
  maxOpens?: number;
}

export interface DeviceStatus {
  online: boolean;
  firmware?: string;
  userCount?: number;
  /** Reason when offline (no secrets / personal data). */
  error?: string;
}

export interface StatusOptions {
  /** Also fetch optional counters (extra ISAPI calls). Heartbeat/PING use the cheap variant. */
  detailed?: boolean;
}

/** Evento de acceso leído del lector (contrato G5: `externalEventId` = serialNo, único por lector). */
export interface DeviceAccessEvent {
  externalEventId: string;
  result: 'GRANTED' | 'DENIED';
  occurredAt: Date;
  employeeNo?: string;
  /** Contenido de la tarjeta/QR presentado, si el lector lo reporta. */
  credentialCode?: string;
  /** Subconjunto no sensible del evento crudo (códigos major/minor, modo de verificación). */
  raw?: Record<string, unknown>;
}

export interface FetchEventsOptions {
  /** Devuelve eventos con hora >= since (inclusive; la API deduplica por externalEventId). */
  since: Date;
  limit?: number;
}

export interface AccessControlDevice {
  upsertCredential(c: CredentialUpsertPayload): Promise<void>;
  revokeCredential(employeeNo: string): Promise<void>;
  openDoor(doorNo?: number): Promise<void>;
  getStatus(opts?: StatusOptions): Promise<DeviceStatus>;
  /** Lee eventos de acceso del lector, ordenados por hora ascendente. Opcional. */
  fetchEvents?(opts: FetchEventsOptions): Promise<DeviceAccessEvent[]>;
}
