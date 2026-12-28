import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CadastreService } from '../cadastre/cadastre.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { IncidentsService } from '../incidents/incidents.service.js';
import { VisitsService } from './visits.service.js';

describe('WS4 visitas, parqueo e incidencias (integración)', () => {
  const prisma = new PrismaService();
  const encryption = new FieldEncryptionService();
  const catalog = new CatalogService(prisma);
  const cadastre = new CadastreService(prisma, encryption, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const visits = new VisitsService(prisma, encryption);
  const incidents = new IncidentsService(prisma);

  const suffix = generateUuidV7().slice(0, 8);
  const tenantA = generateUuidV7();
  const tenantB = generateUuidV7();
  const mk = (tenantId: string, role: 'GUARD' | 'ADMIN'): TenantContext => ({
    tenantId,
    actorType: 'STAFF',
    actorId: `${role.toLowerCase()}-${tenantId.slice(-4)}`,
    channel: 'DASHBOARD',
    role,
  });
  const guard = mk(tenantA, 'GUARD');
  const admin = mk(tenantA, 'ADMIN');
  const adminB = mk(tenantB, 'ADMIN');
  let unitId = '';
  const t0 = new Date('2026-12-21T15:00:00Z');
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({
      data: [
        { id: tenantA, code: `ws4a-${suffix}`, name: `WS4 A ${suffix}`, timezone: 'America/Guayaquil' },
        { id: tenantB, code: `ws4b-${suffix}`, name: `WS4 B ${suffix}`, timezone: 'America/Guayaquil' },
      ],
    });
    const settings = {
      monthlyFeePerSqmCents: 200,
      depositRequiredCents: 10000,
      arrearsToleranceMonths: 2,
      paymentProofDeadlineMinutes: 120,
      extraGuestDeclaredCents: 1000,
      extraGuestUndeclaredCents: 2000,
      entryMarginMinutes: 15,
      generalAdvanceHours: 24,
      shortNoticeAdvanceMinutes: 60,
    };
    await catalog.upsertSettings(admin, settings);
    await catalog.upsertParkingConfig(admin, {
      spots: 2,
      freeMinutes: 60,
      overtimeFeeCentsPerHour: 100,
      rounding: 'CEIL_HOUR',
      alertMarginMinutes: 15,
      maxBilledHours: 10,
      staleExitHours: 6,
    });
    const unitType = await catalog.upsertUnitType(admin, { code: 'DEPTO', name: 'Departamento', includedGuests: 3 });
    const unit = await cadastre.createUnit(admin, {
      number: 'W401',
      floor: 4,
      unitTypeId: unitType.id,
      areaSqm: 70,
      monthlyFeeMode: 'AUTO',
    });
    unitId = unit.id;
    await catalog.upsertSettings(adminB, settings);
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
  });

  const visitInput = (name: string, nationalId: string, extra: Record<string, unknown> = {}) => ({
    hostUnitId: unitId,
    visitorName: name,
    nationalId,
    needsParking: true,
    expectedAt: t0.toISOString(),
    ...extra,
  });

  it('V7: registerAndCheckIn es transaccional; si falla no deja visita huérfana y bloquea duplicados dentro', async () => {
    const ok = await visits.registerAndCheckIn(guard, visitInput('Rosa Paredes', '1700000011'), at(5));
    expect(ok.checkInAt).toBeTruthy();
    expect(ok.parkingSpot).toBe(1);
    expect(ok.passUrl).toContain('/passes/visit/');

    await expect(
      visits.registerAndCheckIn(guard, visitInput('Rosa Paredes', '1700000011'), at(6)),
    ).rejects.toMatchObject({ code: 'VISIT_ALREADY_INSIDE' });

    const before = await prisma.withTenant(guard, (tx) => tx.visit.count({ where: { tenantId: tenantA } }));
    await expect(
      visits.registerAndCheckIn(guard, visitInput('Luis Nuevo', '1700000022', { parkingSpot: 99 }), at(7)),
    ).rejects.toMatchObject({ code: 'PARKING_SPOT_UNAVAILABLE' });
    const after = await prisma.withTenant(guard, (tx) => tx.visit.count({ where: { tenantId: tenantA } }));
    expect(after).toBe(before);
    await visits.checkOut(guard, ok.id, at(30));
  });

  it('V2: con el parqueadero lleno el guardia puede ingresar sin parqueo', async () => {
    const a = await visits.registerAndCheckIn(guard, visitInput('Ana Uno', '1700000031'), at(1));
    const b = await visits.registerAndCheckIn(guard, visitInput('Beto Dos', '1700000032'), at(1));
    expect([a.parkingSpot, b.parkingSpot].sort()).toEqual([1, 2]);
    const c = await visits.registerVisit(guard, visitInput('Caro Tres', '1700000033'));
    await expect(visits.checkIn(guard, c.id, undefined, at(2))).rejects.toMatchObject({
      code: 'NO_PARKING_AVAILABLE',
      statusCode: 409,
    });
    const admitted = await visits.checkIn(guard, c.id, undefined, at(2), { skipParking: true, source: 'MANUAL' });
    expect(admitted.parkingSpot).toBeNull();
    expect(admitted.checkInAt).toBeTruthy();
    for (const v of [a, b, c]) await visits.checkOut(guard, v.id, at(20));
  });

  it('V1: el cobro de exceso se topa en maxBilledHours; solo ADMIN confirma el cobro completo (auditado)', async () => {
    const v = await visits.registerAndCheckIn(guard, visitInput('Olvidado Uno', '1700000041'), at(0));
    await expect(visits.checkOut(guard, v.id, at(100 * 60), { confirmFullCharge: true })).rejects.toMatchObject({
      code: 'FULL_CHARGE_ADMIN_ONLY',
      statusCode: 403,
    });
    const out = await visits.checkOut(guard, v.id, at(100 * 60));
    expect(out.overtimeCents).toBe(1000); // 10 h * 100
    expect(out.overtimeCapped).toBe(true);
    expect(out.fullOvertimeCents).toBe(9900);

    const full = await visits.registerAndCheckIn(guard, visitInput('Olvidado Dos', '1700000042'), at(0));
    const out2 = await visits.checkOut(admin, full.id, at(100 * 60), { confirmFullCharge: true });
    expect(out2.overtimeCents).toBe(9900);
    const audit = await prisma.withTenant(admin, (tx) =>
      tx.auditLog.findFirst({ where: { tenantId: tenantA, entityId: full.id, action: 'VISIT_CHECKED_OUT' } }),
    );
    expect(JSON.stringify(audit?.after)).toContain('overCap');
  });

  it('V1: lista de abiertas con "salida vencida" y alerta única del barrido', async () => {
    const v = await visits.registerAndCheckIn(guard, visitInput('Se Quedó', '1700000051'), at(0));
    const fresh = await visits.registerAndCheckIn(guard, visitInput('Recién Llegó', '1700000052'), at(7 * 60));
    const open = await visits.listOpen(guard, at(7 * 60 + 5));
    expect(open.visits.find((r) => r.id === v.id)?.exitOverdue).toBe(true);
    expect(open.visits.find((r) => r.id === fresh.id)?.exitOverdue).toBe(false);
    expect(open.overdue).toBeGreaterThanOrEqual(1);

    const listed = await visits.list(guard, undefined, at(7 * 60 + 5));
    expect(listed.find((r) => r.id === v.id)?.exitOverdue).toBe(true);

    const first = await visits.sweepOverdueExits(at(7 * 60 + 5));
    expect(first.alerts).toBeGreaterThanOrEqual(1);
    // La segunda barrida puede alertar otras visitas abiertas (otros tests); lo único que importa es
    // que ESTA visita no se alerte dos veces (se verifica con el conteo de auditoría abajo).
    await visits.sweepOverdueExits(at(7 * 60 + 10));
    const alerts = await prisma.withTenant(guard, (tx) =>
      tx.auditLog.count({ where: { tenantId: tenantA, entityId: v.id, action: 'VISIT_EXIT_OVERDUE_ALERT' } }),
    );
    expect(alerts).toBe(1);
    await visits.checkOut(guard, v.id, at(8 * 60));
    await visits.checkOut(guard, fresh.id, at(8 * 60));
  });

  it('V3: ingreso anticipado exige ADMIN y motivo; queda en la auditoría', async () => {
    const early = new Date(t0.getTime() - 3 * 3_600_000);
    const v = await visits.registerVisit(guard, visitInput('Madrugador', '1700000061', { needsParking: false }));
    await expect(visits.checkIn(guard, v.id, undefined, early)).rejects.toMatchObject({ code: 'VISIT_TOO_EARLY' });
    await expect(
      visits.checkIn(guard, v.id, undefined, early, { overrideReason: 'Autorizado por el dueño' }),
    ).rejects.toMatchObject({ code: 'VISIT_TOO_EARLY' });
    await visits.checkIn(admin, v.id, undefined, early, { overrideReason: 'Autorizado por el dueño', source: 'MANUAL' });
    const audit = await prisma.withTenant(admin, (tx) =>
      tx.auditLog.findFirst({ where: { tenantId: tenantA, entityId: v.id, action: 'VISIT_CHECKED_IN' } }),
    );
    expect(audit?.actorId).toBe(admin.actorId);
    expect(JSON.stringify(audit?.after)).toContain('Autorizado por el dueño');
    await visits.checkOut(admin, v.id, at(-120));
  });

  it('V5: cancelar visita pendiente; no se puede cancelar una que ya ingresó; el pase público queda sin PII', async () => {
    const v = await visits.registerVisit(guard, visitInput('Cancelada', '1700000071', { needsParking: false }));
    const cancelled = await visits.cancelVisit(guard, v.id, 'El anfitrión no la espera', at(1));
    expect(cancelled.cancelledAt).toBeTruthy();
    await expect(visits.checkIn(guard, v.id, undefined, at(2))).rejects.toMatchObject({ code: 'VISIT_CANCELLED' });
    const pub = await visits.getPublicVisitPass(v.passToken, at(2));
    expect(pub.status).toBe('CANCELLED');
    expect(pub.visitorName).toBeNull();
    expect(pub.qrDataUrl).toBeNull();

    const inside = await visits.registerAndCheckIn(
      guard,
      visitInput('Ya Entró', '1700000072', { needsParking: false }),
      at(2),
    );
    await expect(visits.cancelVisit(guard, inside.id)).rejects.toMatchObject({ code: 'VISIT_ALREADY_CHECKED_IN' });
    await visits.checkOut(guard, inside.id, at(10));
  });

  it('V6: lista negra por hash HMAC; bloquea registro, check-in y QR, con aislamiento por edificio', async () => {
    const entry = await visits.addToBlacklist(admin, { nationalId: '1700000081', reason: 'Agresión al personal' });
    expect(entry.nationalIdMask).toBe('******0081');
    expect(JSON.stringify(entry)).not.toContain('1700000081');
    await expect(
      visits.addToBlacklist(admin, { nationalId: ' 1700000081 ', reason: 'otra vez' }),
    ).rejects.toMatchObject({ code: 'BLACKLIST_DUPLICATE' });

    const raw = await prisma.withTenant(admin, (tx) => tx.visitorBlacklist.findFirst({ where: { id: entry.id } }));
    expect(raw?.nationalIdHash).toMatch(/^[0-9a-f]{64}$/);

    await expect(visits.registerVisit(guard, visitInput('Persona Vetada', '1700000081'))).rejects.toMatchObject({
      code: 'VISITOR_BLACKLISTED',
      statusCode: 403,
    });
    await expect(
      visits.registerAndCheckIn(guard, visitInput('Persona Vetada', '1700000081'), at(3)),
    ).rejects.toMatchObject({ code: 'VISITOR_BLACKLISTED' });

    const pre = await visits.registerVisit(guard, visitInput('Registrada Antes', '1700000082', { needsParking: false }));
    await visits.addToBlacklist(admin, { nationalId: '1700000082', reason: 'Robo' });
    await expect(visits.checkIn(guard, pre.id, undefined, at(3))).rejects.toMatchObject({
      code: 'VISITOR_BLACKLISTED',
    });
    const qr = await visits.verifyVisitQr(guard, pre.passToken, true, at(3));
    expect(qr.valid).toBe(false);
    expect(qr.status).toBe('BLACKLISTED');

    const blocked = await prisma.withTenant(admin, (tx) =>
      tx.auditLog.count({ where: { tenantId: tenantA, action: 'VISIT_BLOCKED_BLACKLIST' } }),
    );
    expect(blocked).toBeGreaterThanOrEqual(3);

    expect(await visits.listBlacklist(adminB)).toHaveLength(0);
    const unitTypeB = await catalog.upsertUnitType(adminB, { code: 'DEPTO', name: 'Departamento', includedGuests: 3 });
    const unitB = await cadastre.createUnit(adminB, {
      number: 'B1',
      floor: 1,
      unitTypeId: unitTypeB.id,
      areaSqm: 50,
      monthlyFeeMode: 'AUTO',
    });
    const okInB = await visits.registerVisit(mk(tenantB, 'GUARD'), {
      hostUnitId: unitB.id,
      visitorName: 'Mismo Documento',
      nationalId: '1700000081',
      needsParking: false,
      expectedAt: t0.toISOString(),
    });
    expect(okInB.id).toBeTruthy();

    await visits.removeFromBlacklist(admin, entry.id);
    const again = await visits.registerVisit(guard, visitInput('Perdonado', '1700000081', { needsParking: false }));
    expect(again.id).toBeTruthy();
  });

  it('V9: anonimiza visitas cerradas antiguas, nunca las que siguen dentro, y respeta retención 0', async () => {
    const old = new Date('2026-06-01T15:00:00Z');
    const closed = await visits.registerAndCheckIn(
      guard,
      visitInput('Vieja Cerrada', '1700000091', { expectedAt: old.toISOString(), needsParking: false }),
      old,
    );
    await visits.checkOut(guard, closed.id, new Date(old.getTime() + 3_600_000));
    const stillInside = await visits.registerAndCheckIn(
      guard,
      visitInput('Vieja Dentro', '1700000092', { expectedAt: old.toISOString(), needsParking: false }),
      old,
    );
    const recent = await visits.registerVisit(guard, visitInput('Reciente', '1700000093', { needsParking: false }));

    await prisma.withTenant(admin, (tx) =>
      tx.tenantSettings.update({ where: { tenantId: tenantA }, data: { visitRetentionDays: 0 } }),
    );
    const disabledRun = await visits.anonymizeOldVisits(at(0));
    const rowsDisabled = await prisma.withTenant(admin, (tx) => tx.visit.findFirst({ where: { id: closed.id } }));
    expect(rowsDisabled?.anonymizedAt).toBeNull();
    expect(disabledRun.anonymized).toBeGreaterThanOrEqual(0);

    await prisma.withTenant(admin, (tx) =>
      tx.tenantSettings.update({ where: { tenantId: tenantA }, data: { visitRetentionDays: 90 } }),
    );
    await visits.anonymizeOldVisits(at(0));
    const rows = await prisma.withTenant(admin, (tx) =>
      tx.visit.findMany({ where: { id: { in: [closed.id, stillInside.id, recent.id] } } }),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(closed.id)?.visitorName).toBe('Visitante anonimizado');
    expect(byId.get(closed.id)?.nationalIdEnc).toBe('');
    expect(byId.get(closed.id)?.anonymizedAt).toBeTruthy();
    expect(byId.get(stillInside.id)?.visitorName).toBe('Vieja Dentro');
    expect(byId.get(recent.id)?.visitorName).toBe('Reciente');
    await visits.checkOut(guard, stillInside.id, at(0));
  });

  it('V10: una emergencia deja alerta auditada y una incidencia normal no', async () => {
    const { ticket } = await incidents.create(guard, {
      category: 'EMERGENCIA',
      location: 'Piscina',
      description: 'Persona herida',
      urgency: 'EMERGENCY',
    });
    const alerts = await prisma.withTenant(admin, (tx) =>
      tx.auditLog.count({ where: { tenantId: tenantA, entityId: ticket.id, action: 'EMERGENCY_ALERT' } }),
    );
    expect(alerts).toBe(1);
    const normal = await incidents.create(guard, {
      category: 'Mantenimiento',
      location: 'Lobby',
      description: 'Foco quemado',
      urgency: 'LOW',
    });
    const none = await prisma.withTenant(admin, (tx) =>
      tx.auditLog.count({ where: { tenantId: tenantA, entityId: normal.ticket.id, action: 'EMERGENCY_ALERT' } }),
    );
    expect(none).toBe(0);
  });
});
