import { describe, expect, it } from 'vitest';
import { HeuristicConfigExtractor } from './config-extractor.js';

describe('HeuristicConfigExtractor (Spec 013)', () => {
  it('extracts amenities, deposit, arrears tolerance and flags missing decisions from manual text', async () => {
    const extractor = new HeuristicConfigExtractor();
    const res = await extractor.extract({
      tenantCode: 'torre-sol',
      tenantName: 'Torre del Sol',
      timezone: 'America/Guayaquil',
      documentText: `
        # Manual de Uso — Torre del Sol
        Garantía reembolsable de USD 150.00 para eventos.
        Se bloquean reservas con más de 3 meses de mora.
        Se debe cancelar con al menos 48 horas de anticipación.
        Áreas disponibles: Gimnasio, Zona BBQ y Salón Comunal.
      `,
    });

    expect(res.source).toBe('heuristic');
    expect(res.extractedConfig.tenant.code).toBe('torre-sol');
    expect(res.extractedConfig.settings.depositRequiredCents).toBe(15000);
    expect(res.extractedConfig.settings.arrearsToleranceMonths).toBe(3);
    expect(res.extractedConfig.settings.cancellationPolicy).toEqual({
      minHoursBefore: 48,
      cleaningFeeHandling: 'NON_REFUNDABLE',
    });
    const codes = res.extractedConfig.amenities.map((a) => a.code);
    expect(codes).toContain('GYM');
    expect(codes).toContain('BBQ');
    expect(codes).toContain('COMMUNITY_HALL');
    expect(res.missingDecisions.length).toBeGreaterThan(0);
  });
});
