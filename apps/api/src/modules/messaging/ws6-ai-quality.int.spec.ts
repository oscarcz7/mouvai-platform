import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { emptyTurnMetrics } from './ai-usage.js';
import { formatManualEvidence } from './manual-evidence.js';
import { ManualSearchService } from './manual-search.service.js';
import { WaPolicyService } from './wa-policy.service.js';

describe('WS6 RAG del manual y métricas de IA (PostgreSQL real, RLS)', () => {
  const prisma = new PrismaService();
  const manual = new ManualSearchService(prisma);
  const policy = new WaPolicyService(prisma);
  const suffix = generateUuidV7().slice(0, 8);
  const tenantA = generateUuidV7();
  const tenantB = generateUuidV7();
  const ctxB: TenantContext = { tenantId: tenantB, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantA, code: `ws6-a-${suffix}`, name: 'WS6 A', whatsappPhoneNumberId: `ws6-a-${suffix}` },
        { id: tenantB, code: `ws6-b-${suffix}`, name: 'WS6 B', whatsappPhoneNumberId: `ws6-b-${suffix}` },
      ],
    });
    await manual.replaceDocument(
      tenantA,
      'Manual de convivencia',
      [
        '# Mascotas',
        'Las mascotas deben ir con correa. Los perros no pueden ingresar al gimnasio ni a la piscina.',
        '# Ruido',
        'El ruido molesto está prohibido entre las 22:00 y las 07:00. La multa por ruido es de USD 30.',
        '# Mudanzas',
        'Las mudanzas se hacen de lunes a sábado con aviso previo a administración.',
      ].join('\n\n'),
    );
    await manual.replaceDocument(tenantB, 'Otro edificio', '# Piscina\n\nLa piscina cierra a las 20:00 en el edificio B.');
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
  });

  it('encuentra la norma relevante y la rankea primero, con puntaje y etapa', async () => {
    const hits = await manual.search(tenantA, 'multa por ruido', 3);
    expect(hits[0]!.sectionTitle).toBe('Ruido');
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits[0]!.matchedBy).toBe('fts');
  });

  it('una pregunta en lenguaje natural usa OR cuando AND no encuentra nada', async () => {
    const hits = await manual.search(tenantA, '¿Puedo llevar a mi perro al gimnasio?', 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.sectionTitle).toBe('Mascotas');
    expect(formatManualEvidence(hits).sources[0]).toBe('Manual de convivencia · Mascotas');
  });

  it('tolera errores de tipeo con trigramas', async () => {
    const hits = await manual.search(tenantA, 'mudansas', 3);
    expect(hits[0]?.sectionTitle).toBe('Mudanzas');
    expect(hits[0]?.matchedBy).toBe('trgm');
  });

  it('sin evidencia devuelve vacío (el agente dice "no sé"), también con consulta hostil', async () => {
    expect(await manual.search(tenantA, 'dron helicóptero', 3)).toEqual([]);
    expect(await manual.search(tenantA, "'; DROP TABLE tenant_manual_chunks; --", 3)).toEqual([]);
    expect(await manual.search(tenantA, '   ', 3)).toEqual([]);
  });

  it('el manual de un edificio no aparece en búsquedas de otro (RLS)', async () => {
    expect((await manual.search(tenantA, 'piscina cierra 20:00', 5)).map((h) => h.documentName)).not.toContain('Otro edificio');
    expect((await manual.search(tenantB, 'piscina cierra', 3))[0]?.documentName).toBe('Otro edificio');
  });

  it('agrega métricas por tenant/día/modelo y las aísla por edificio', async () => {
    const m = { ...emptyTurnMetrics('claude-haiku-4-5'), llmCalls: 2, inputTokens: 300, outputTokens: 40, costMicros: 500, latencyMs: 900, toolCalls: 1, toolErrors: 1 };
    await policy.recordAiMetrics(tenantA, '2026-12-20', m);
    await policy.recordAiMetrics(tenantA, '2026-12-20', { ...m, llmCalls: 1, latencyMs: 300, toolErrors: 0, toolCalls: 0 });
    await policy.recordAiMetrics(tenantA, '2026-12-20', { ...m, model: 'claude-sonnet-4-5' });
    const rows = await policy.getAiMetrics(tenantA, '2026-12-01', '2026-12-31');
    const haiku = rows.find((r) => r.model === 'claude-haiku-4-5')!;
    expect(haiku).toMatchObject({
      turns: 2, llmCalls: 3, inputTokens: 600, outputTokens: 80, costMicros: 1000,
      toolCalls: 1, toolErrors: 1, maxLatencyMs: 900, avgLatencyMs: 400,
    });
    expect(rows).toHaveLength(2);
    expect(await policy.getAiMetrics(tenantB, '2026-12-01', '2026-12-31')).toEqual([]);
    expect(await prisma.withTenant(ctxB, (tx) => tx.waAiMetricsDaily.count())).toBe(0);
  });
});
