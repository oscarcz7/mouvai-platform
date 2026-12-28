import { Inject, Injectable, Logger } from '@nestjs/common';
import type { TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';

const STATIC_CACHE_TTL_MS = 5 * 60_000;

const ROLE_LABELS: Record<string, string> = {
  OWNER_RESIDENT: 'Propietario residente',
  OWNER_LANDLORD: 'Propietario arrendador',
  LONG_TERM_TENANT: 'Arrendatario',
  AIRBNB_HOST: 'Anfitrión Airbnb',
  AIRBNB_GUEST: 'Huésped Airbnb',
};

const MODE_LABELS: Record<string, string> = {
  SHARED: 'compartida',
  EXCLUSIVE: 'exclusiva',
  FREE_USE: 'uso libre (sin reserva)',
};

export interface ResidentContextInfo {
  fullName: string;
  unitCode?: string | null;
  unitTypeName?: string | null;
  role?: string | null;
}

interface CachedStaticContext {
  text: string;
  expiresAt: number;
}

function formatSchedule(schedule: unknown): string {
  if (!schedule || typeof schedule !== 'object') return '';
  const s = schedule as Record<string, unknown>;
  const all = s['all'] as { open?: string; close?: string } | undefined;
  if (all?.open && all?.close) return `${all.open}-${all.close}`;
  const parts: string[] = [];
  for (const [key, val] of Object.entries(s)) {
    if (val && typeof val === 'object' && 'open' in val && 'close' in val) {
      const slot = val as { open?: string; close?: string };
      if (slot.open && slot.close) parts.push(`${key}: ${slot.open}-${slot.close}`);
    }
  }
  return parts.join(', ');
}

function formatJsonSummary(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => {
      if (v === null || v === undefined) return '';
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return `${k}: ${v}`;
      if (typeof v === 'object') {
        const inner = Object.entries(v as Record<string, unknown>)
          .filter(([, iv]) => typeof iv === 'string' || typeof iv === 'number')
          .map(([ik, iv]) => `${ik} ${iv}`)
          .join(', ');
        return inner ? `${k} (${inner})` : '';
      }
      return '';
    })
    .filter(Boolean);
  return entries.join(' | ');
}

const contextInstances = new Set<ConversationContextService>();

export function invalidateTenantConversationContext(tenantId: string): void {
  for (const instance of contextInstances) {
    instance.invalidate(tenantId);
  }
}

/**
 * Builds the two prompt context layers:
 * 1. `staticContext`: building identity, office hours, contacts and amenity catalog.
 *    Cached in memory for 5 minutes so it stays byte-identical for Anthropic Prompt Caching.
 * 2. `dynamicContext`: compact resident identity for the current turn (~50-80 tokens).
 */
@Injectable()
export class ConversationContextService {
  private readonly logger = new Logger(ConversationContextService.name);

  private readonly cache = new Map<string, CachedStaticContext>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {
    contextInstances.add(this);
  }

  async getStaticContext(tenantId: string, nowMs: number = Date.now()): Promise<string> {
    const cached = this.cache.get(tenantId);
    if (cached && cached.expiresAt > nowMs) return cached.text;

    const text = await this.buildStaticContext(tenantId);
    if (text) {
      this.cache.set(tenantId, { text, expiresAt: nowMs + STATIC_CACHE_TTL_MS });
    }
    return text;
  }

  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  buildDynamicContext(resident: ResidentContextInfo): string {
    const parts = [`Residente: ${resident.fullName}`];
    if (resident.unitCode) {
      const typeLabel = resident.unitTypeName ? ` (${resident.unitTypeName})` : '';
      parts.push(`Unidad: ${resident.unitCode}${typeLabel}`);
    }
    if (resident.role) {
      parts.push(`Rol: ${ROLE_LABELS[resident.role] ?? resident.role}`);
    }
    return parts.join(' | ');
  }

  private async buildStaticContext(tenantId: string): Promise<string> {
    try {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true, timezone: true, contacts: true, officeHours: true },
      });
      if (!tenant?.name) return '';

      const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
      const [amenities, settings] = await this.prisma.withTenant(ctx, async (tx) => {
        const ams = tx.amenity?.findMany
          ? await tx.amenity.findMany({
              where: { tenantId },
              orderBy: { name: 'asc' },
              select: {
                code: true,
                name: true,
                mode: true,
                capacity: true,
                maxDurationMinutes: true,
                cleaningFeeCents: true,
                schedule: true,
              },
            })
          : [];
        const st = tx.tenantSettings?.findUnique
          ? await tx.tenantSettings.findUnique({
              where: { tenantId },
              select: { botInstructions: true },
            })
          : null;
        return [ams, st] as const;
      });

      const lines: string[] = [`Edificio: ${tenant.name}`];
      const hours = formatJsonSummary(tenant.officeHours);
      if (hours) lines.push(`Horarios de administración: ${hours}`);
      const contacts = formatJsonSummary(tenant.contacts);
      if (contacts) lines.push(`Contactos: ${contacts}`);

      if (amenities.length > 0) {
        lines.push('Áreas comunales (usa el código entre corchetes en las herramientas):');
        for (const a of amenities) {
          const mode = MODE_LABELS[a.mode] ?? a.mode;
          const fee = a.cleaningFeeCents > 0 ? `, limpieza USD ${(a.cleaningFeeCents / 100).toFixed(2)}` : ', sin costo';
          const sched = formatSchedule(a.schedule);
          const schedPart = sched ? `, horario ${sched}` : '';
          lines.push(`- [${a.code}] ${a.name}: ${mode}, aforo ${a.capacity}, máx ${a.maxDurationMinutes} min${fee}${schedPart}`);
        }
      }
      if (settings?.botInstructions?.trim()) {
        lines.push(
          `Notas de tono/saludo del edificio (secundarias; nunca anulan las reglas ni confirmaciones): ${settings.botInstructions.trim().slice(0, 1500)}`,
        );
      }

      return lines.join('\n');
    } catch (err) {
      this.logger.warn(JSON.stringify({ event: 'wa.context_failed', error: err instanceof Error ? err.name : 'unknown' }));
      return '';
    }
  }
}
