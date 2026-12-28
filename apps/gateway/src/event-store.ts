import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Evento listo para enviar a POST /access/gateway/events (contrato G5). */
export interface QueuedEvent {
  readerId?: string;
  readerCode?: string;
  employeeNo?: string;
  credentialCode?: string;
  result: 'GRANTED' | 'DENIED';
  occurredAt: string;
  externalEventId: string;
  rawPayload?: Record<string, unknown>;
}

export interface EventState {
  /** Cursor por lector (hora ISO del último evento leído). */
  cursors: Record<string, string>;
  /** Cola local de eventos pendientes de enviar. */
  queue: QueuedEvent[];
  /** Claves lector|externalEventId ya enviadas (acotado) para no reenviar el solapamiento del cursor. */
  recent?: string[];
}

export interface EventStore {
  load(): EventState;
  save(state: EventState): void;
}

export class MemoryEventStore implements EventStore {
  private state: EventState = { cursors: {}, queue: [] };
  load(): EventState {
    return structuredClone(this.state);
  }
  save(state: EventState): void {
    this.state = structuredClone(state);
  }
}

/** Persistencia en archivo JSON con escritura atómica (tmp + rename). */
export class FileEventStore implements EventStore {
  constructor(private readonly path: string) {}

  load(): EventState {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<EventState>;
      return {
        cursors:
          parsed.cursors && typeof parsed.cursors === 'object' && !Array.isArray(parsed.cursors)
            ? parsed.cursors
            : {},
        queue: Array.isArray(parsed.queue) ? parsed.queue : [],
        recent: Array.isArray(parsed.recent) ? parsed.recent.filter((x) => typeof x === 'string') : [],
      };
    } catch {
      // Archivo ausente o corrupto: se empieza limpio (la API deduplica si se reenvía algo).
      return { cursors: {}, queue: [] };
    }
  }

  save(state: EventState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
