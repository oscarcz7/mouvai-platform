import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InMemoryJobQueue } from '../../common/queue/job-queue.interface.js';
import { FieldEncryptionService } from '../auth/crypto/field-encryption.service.js';
import { CadastreService } from '../cadastre/cadastre.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { VisitsService } from '../visits/visits.service.js';
import { BillingService } from './billing.service.js';

/** WS2 (F1-F13): finance hardening against the real database. */
describe('WS2 Finanzas: endurecimiento (F1-F13)', () => {
  const prisma = new PrismaService();
  const enc = new FieldEncryptionService();
  const catalog = new CatalogService(prisma);
  const cadastre = new CadastreService(prisma, enc, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const queue = new InMemoryJobQueue();
  const billing = new BillingService(prisma, undefined, queue);
  const visits = new VisitsService(prisma, enc);

  const tenantId = generateUuidV7();
  const mk = (actorId: string, role: TenantContext['role']): TenantContext => ({
    tenantId,
    actorType: 'STAFF',
    actorId,
    channel: 'DASHBOARD',
    role,
  });
  const accA = mk('acc-a', 'ACCOUNTANT');
  const accB = mk('acc-b', 'ACCOUNTANT');
  const admin = mk('admin-1', 'ADMIN');
  const superA = mk('acc-a', 'SUPERADMIN'); // same actor id as accA, to test self-approval override
  const NOW = new Date('2026-12-10T15:00:00Z');
  let unitId = '';
  let seq = 0;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

  const proofInput = (over: Record<string, unknown> = {}) => ({
    unitId,
    fileKey: `f-${++seq}`,
    bank: 'Banco Pichincha',
    amountCents: 1000 + seq,
    transferDate: '2026-12-09T12:00:00Z',
    reference: `REF-${1000 + seq}`,
    ...over,
  });
  const submit = (ctx: TenantContext, over: Record<string, unknown> = {}) =>
    billing.submitPaymentProof(ctx, proofInput(over) as never, NOW);
  const audits = (action: string, entityId?: string) =>
    prisma.withTenant(accA, (tx) =>
      tx.auditLog.findMany({ where: { tenantId, action, ...(entityId ? { entityId } : {}) } }),
    );
  const makeReservation = (status: string, extra: Record<string, unknown> = {}) =>
    prisma.withTenant(accA, (tx) =>
      tx.reservation.create({
        data: {
          id: generateUuidV7(),
          tenantId,
          unitId,
          startsAt: new Date('2026-12-20T15:00:00Z'),
          endsAt: new Date('2026-12-20T19:00:00Z'),
          status: status as never,
          totalCents: 2000,
          charges: [{ type: 'CLEANING', amountCents: 2000 }],
          ...extra,
        },
      }),
    );

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: tenantId, code: `ws2-${tenantId.slice(0, 8)}`, name: 'WS2' } });
    await catalog.upsertSettings(superA, {
      depositRequiredCents: 0,
      arrearsToleranceMonths: 2,
      paymentProofDeadlineMinutes: 90,
      extraGuestDeclaredCents: 500,
      extraGuestUndeclaredCents: 1000,
      entryMarginMinutes: 15,
      generalAdvanceHours: 24,
      shortNoticeAdvanceMinutes: 60,
      monthlyFeeDueDay: 10,
      manualAdjustmentMaxCents: 50_000,
      paymentReviewSlaMinutes: 60,
    });
    const t = await catalog.upsertUnitType(superA, { code: 'TP', name: 'Tipo', includedGuests: 1 });
    unitId = (await cadastre.createUnit(superA, { number: '1', floor: 1, unitTypeId: t.id, monthlyFeeCents: 5000 })).id;
    await prisma.tenant.update({
      where: { id: tenantId },
      data: { bankAccounts: [{ bank: 'Pichincha', account: '2200123456', holder: 'Edificio Noah SA' }] },
    });
  });
  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('F1: pagos y ajustes manuales con rol, motivo, tope, prefijos reservados y recibo', async () => {
    const base = { unitId, description: 'Ajuste por cobro duplicado de enero' };
    await expect(
      billing.addLedgerEntry(admin, { ...base, type: 'ADJUSTMENT', amountCents: -100 }),
    ).rejects.toMatchObject({ code: 'LEDGER_ROLE_FORBIDDEN', statusCode: 403 });
    await expect(
      billing.addLedgerEntry(accA, { ...base, type: 'ADJUSTMENT', amountCents: -100, reference: 'monthly_fee:2026-12:x' }),
    ).rejects.toMatchObject({ code: 'RESERVED_REFERENCE' });
    await expect(
      billing.addLedgerEntry(accA, { ...base, description: 'corto', type: 'ADJUSTMENT', amountCents: -100 }),
    ).rejects.toMatchObject({ code: 'ADJUSTMENT_REASON_REQUIRED' });
    await expect(
      billing.addLedgerEntry(accA, { ...base, type: 'ADJUSTMENT', amountCents: -60_000 }),
    ).rejects.toMatchObject({ code: 'ADJUSTMENT_OVER_LIMIT' });
    const big = await billing.addLedgerEntry(superA, { ...base, type: 'ADJUSTMENT', amountCents: -60_000 });
    expect(big.amountCents).toBe(-60_000);

    const pay = (await billing.addLedgerEntry(accA, {
      unitId,
      type: 'PAYMENT',
      amountCents: -2500,
      description: 'Efectivo ventanilla',
      reference: 'EFE-001',
    })) as { id: string; receiptCode?: string; source?: string | null };
    expect(pay.receiptCode).toMatch(/^REC-\d{6}$/);
    expect(pay.source).toBe('MANUAL');
    await expect(
      billing.addLedgerEntry(admin, { unitId, type: 'PAYMENT', amountCents: -1, description: 'x' }),
    ).rejects.toMatchObject({ code: 'LEDGER_ROLE_FORBIDDEN' });
    // Ordinary charges are still open to ADMIN.
    await expect(
      billing.addLedgerEntry(admin, { unitId, type: 'DAMAGE', amountCents: 500, description: 'Vidrio roto' }),
    ).resolves.toMatchObject({ amountCents: 500 });
  });

  it('F2: no se aprueba el comprobante propio; SUPERADMIN solo con motivo auditado', async () => {
    const own = await submit(accA);
    expect(own.proof.submittedBy).toBe('acc-a');
    await expect(billing.approvePaymentProof(accA, own.proof.id, NOW)).rejects.toMatchObject({
      code: 'SELF_APPROVAL_FORBIDDEN',
      statusCode: 403,
    });
    await expect(billing.approvePaymentProof(superA, own.proof.id, NOW)).rejects.toMatchObject({
      code: 'SELF_APPROVAL_REASON_REQUIRED',
    });
    await expect(
      billing.approvePaymentProof(superA, own.proof.id, NOW, { overrideReason: 'corto' }),
    ).rejects.toMatchObject({ code: 'SELF_APPROVAL_REASON_REQUIRED' });
    const ok = await billing.approvePaymentProof(superA, own.proof.id, NOW, {
      overrideReason: 'Contador único de turno, revisado con la administradora',
    });
    expect(ok.proof.status).toBe('APPROVED');
    const [a] = await audits('PAYMENT_PROOF_APPROVED', own.proof.id);
    expect(a!.after).toMatchObject({ selfApproval: true });

    const other = await submit(accA);
    await expect(billing.approvePaymentProof(accB, other.proof.id, NOW)).resolves.toMatchObject({
      proof: { status: 'APPROVED', reviewedBy: 'acc-b' },
    });
  });

  it('F3: duplicados normalizados, sin contar rechazados, con confirmación explícita', async () => {
    const first = await submit(accA, { reference: '000-ABC123', amountCents: 7777 });
    const dup = await submit(accA, { reference: ' abc 123 ', amountCents: 7777, transferDate: '2026-12-09T20:00:00Z' });
    expect(dup.possibleDuplicate).toBe(true);
    expect(dup.proof.duplicateOfId).toBe(first.proof.id);
    expect(dup.reviewFlags).toContain('POSSIBLE_DUPLICATE');
    // Another day is not a duplicate.
    const nextDay = await submit(accA, { reference: 'ABC123', amountCents: 7777, transferDate: '2026-12-08T12:00:00Z' });
    expect(nextDay.possibleDuplicate).toBe(false);

    await expect(billing.approvePaymentProof(accB, dup.proof.id, NOW)).rejects.toMatchObject({
      code: 'PAYMENT_PROOF_POSSIBLE_DUPLICATE',
      statusCode: 409,
    });
    await expect(
      billing.approvePaymentProof(accB, dup.proof.id, NOW, { confirmDuplicate: true }),
    ).resolves.toMatchObject({ proof: { status: 'APPROVED' } });

    // A rejected original no longer makes later proofs duplicates.
    const o = await submit(accA, { reference: 'ZZ-9001', amountCents: 8888 });
    await billing.rejectPaymentProof(accB, o.proof.id, 'Ilegible', NOW);
    const again = await submit(accA, { reference: 'ZZ9001', amountCents: 8888 });
    expect(again.possibleDuplicate).toBe(false);
    expect(again.proof.duplicateOfId).toBeNull();
    const listed = await billing.listPaymentProofs(accB, 'PENDING', NOW);
    expect(listed.find((p) => p.id === nextDay.proof.id)).toMatchObject({ isPossibleDuplicate: false, submittedByMe: false });
    expect(listed.find((p) => p.id === dup.proof.id)).toBeUndefined(); // approved above
  });

  it('F4: destinatario distinto o ilegible queda marcado para revisión (sin rechazo automático)', async () => {
    const bad = await submit(accA, { extractedBy: 'AI', recipientAccount: '9999999999' });
    expect(bad.reviewFlags).toContain('RECIPIENT_MISMATCH');
    expect(bad.proof.status).toBe('PENDING');
    const good = await submit(accA, { extractedBy: 'AI', recipientAccount: '****3456' });
    expect(good.reviewFlags).toEqual([]);
    const unknown = await submit(accA, { extractedBy: 'AI' });
    expect(unknown.reviewFlags).toContain('RECIPIENT_UNVERIFIED');
    const human = await submit(accA); // manual registration without beneficiary data: nothing to compare
    expect(human.reviewFlags).toEqual([]);
  });

  it('F5: monto, fecha y referencia inválidos dan 422 y no crean comprobante', async () => {
    const before = await prisma.withTenant(accA, (tx) => tx.paymentProof.count());
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ amountCents: 99_999_999 }, 'INVALID_AMOUNT'],
      [{ transferDate: 'no-es-fecha' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2026-02-31' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2027-06-01T00:00:00Z' }, 'INVALID_TRANSFER_DATE'],
      [{ transferDate: '2024-01-01T00:00:00Z' }, 'INVALID_TRANSFER_DATE'],
      [{ reference: '..' }, 'INVALID_REFERENCE'],
    ];
    for (const [over, code] of bad) {
      await expect(submit(accA, over)).rejects.toMatchObject({ code, statusCode: 422 });
    }
    expect(await prisma.withTenant(accA, (tx) => tx.paymentProof.count())).toBe(before);
  });

  it('F6: comprobante y archivo en una transacción; binario auditado', async () => {
    const before = await prisma.withTenant(accA, (tx) => tx.paymentProof.count());
    await expect(
      submit(accA, { file: { data: Buffer.from('<html>x</html>'), mimeType: 'image/png' } }),
    ).rejects.toMatchObject({ code: 'INVALID_PROOF_FILE_CONTENT' });
    await expect(
      submit(accA, { file: { data: png, mimeType: 'image/gif' } }),
    ).rejects.toMatchObject({ code: 'INVALID_PROOF_FILE_TYPE' });
    expect(await prisma.withTenant(accA, (tx) => tx.paymentProof.count())).toBe(before);

    const r = await submit(accA, { file: { data: png, mimeType: 'image/png' } });
    const file = await billing.getPaymentProofFile(accB, r.proof.id);
    expect(Buffer.isBuffer(file!.content)).toBe(true);
    expect(file!.content.equals(png)).toBe(true);
    expect(file!.mimeType).toBe('image/png');
    expect(await audits('PAYMENT_PROOF_FILE_VIEWED', r.proof.id)).toHaveLength(1);
    expect(await billing.getPaymentProofFile(accB, (await submit(accA)).proof.id)).toBeNull();
  });

  it('F8: rechazar renueva el hold y vuelve a PENDING_PAYMENT solo sin otros comprobantes pendientes; notifica', async () => {
    const res = await makeReservation('PENDING_PAYMENT', { holdExpiresAt: new Date('2026-12-10T15:05:00Z') });
    const p1 = await submit(accA, { reservationId: res.id, amountCents: 1000 });
    const p2 = await submit(accA, { reservationId: res.id, amountCents: 1000 });
    const status = () =>
      prisma.withTenant(accA, (tx) => tx.reservation.findUniqueOrThrow({ where: { id: res.id } }));
    expect((await status()).status).toBe('IN_REVIEW');

    queue.enqueued.length = 0;
    await billing.rejectPaymentProof(accB, p1.proof.id, 'Monto ilegible', NOW);
    expect((await status()).status).toBe('IN_REVIEW'); // p2 is still waiting
    await billing.rejectPaymentProof(accB, p2.proof.id, 'Referencia incorrecta', NOW);
    const after = await status();
    expect(after.status).toBe('PENDING_PAYMENT');
    expect(after.holdExpiresAt!.getTime()).toBe(NOW.getTime() + 90 * 60_000);
    expect(queue.enqueued.map((e) => e.payload['kind'])).toEqual(['REJECTED', 'REJECTED']);
    expect(queue.enqueued[0]!.queueName).toBe('billing.notify-resident');
  });

  it('F8/F10: aprobación notifica y un pago sobre reserva vencida queda registrado y marcado', async () => {
    const ok = await makeReservation('PENDING_PAYMENT', { holdExpiresAt: new Date('2026-12-11T00:00:00Z') });
    const proof = await submit(accA, { reservationId: ok.id, amountCents: 2000 });
    queue.enqueued.length = 0;
    const approved = await billing.approvePaymentProof(accB, proof.proof.id, NOW);
    expect(approved.reservationConfirmed).toBe(true);
    expect(approved.anomaly).toBeNull();
    expect(queue.enqueued[0]!.payload).toMatchObject({ kind: 'APPROVED', reservationConfirmed: true, proofId: proof.proof.id });

    const dead = await makeReservation('PENDING_PAYMENT', { holdExpiresAt: new Date('2026-12-11T00:00:00Z') });
    const late = await submit(accA, { reservationId: dead.id, amountCents: 2000 });
    await prisma.withTenant(accA, (tx) =>
      tx.reservation.update({ where: { id: dead.id }, data: { status: 'EXPIRED' } }),
    );
    queue.enqueued.length = 0;
    const res = await billing.approvePaymentProof(accB, late.proof.id, NOW);
    expect(res.anomaly).toBe('RESERVATION_EXPIRED');
    expect(res.reservationConfirmed).toBe(false);
    expect(res.proof.paymentAnomaly).toBe('RESERVATION_EXPIRED');
    const state = await prisma.withTenant(accA, async (tx) => ({
      reservation: await tx.reservation.findUniqueOrThrow({ where: { id: dead.id } }),
      entries: await tx.ledgerEntry.findMany({ where: { tenantId, reference: `RESERVATION:${dead.id}` } }),
    }));
    expect(state.reservation.status).toBe('EXPIRED');
    // The money is recorded (credit), but no charge was posted for the dead reservation.
    expect(state.entries.map((e) => e.type)).toEqual(['PAYMENT']);
    expect(await audits('PAYMENT_ON_INACTIVE_RESERVATION', late.proof.id)).toHaveLength(1);
    expect(queue.enqueued[0]!.payload).toMatchObject({ anomaly: 'RESERVATION_EXPIRED' });
  });

  it('F9: alerta de SLA una sola vez por comprobante y expiración configurable de IN_REVIEW', async () => {
    const res = await makeReservation('PENDING_PAYMENT', { holdExpiresAt: new Date('2026-12-11T00:00:00Z') });
    const stale = await submit(accA, { reservationId: res.id, amountCents: 2000 });
    await prisma.withTenant(accA, (tx) =>
      tx.paymentProof.update({ where: { id: stale.proof.id }, data: { createdAt: new Date('2026-12-09T00:00:00Z') } }),
    );
    const first = await billing.sweepPaymentReviewSla(NOW, tenantId);
    expect(first.alerts).toBeGreaterThanOrEqual(1);
    expect(await audits('PAYMENT_REVIEW_SLA_BREACHED', stale.proof.id)).toHaveLength(1);
    expect((await billing.sweepPaymentReviewSla(NOW, tenantId)).alerts).toBe(0);
    const listed = await billing.listPaymentProofs(accB, 'PENDING', NOW);
    expect(listed.find((p) => p.id === stale.proof.id)).toMatchObject({ overSla: true });

    // Without an expiry the reservation keeps its slot...
    expect(first.expired).toBe(0);
    expect(
      (await prisma.withTenant(accA, (tx) => tx.reservation.findUniqueOrThrow({ where: { id: res.id } }))).status,
    ).toBe('IN_REVIEW');
    // ...with one configured it is released and audited.
    await prisma.withTenant(accA, (tx) =>
      tx.tenantSettings.update({ where: { tenantId }, data: { paymentReviewExpiryMinutes: 120 } }),
    );
    const second = await billing.sweepPaymentReviewSla(NOW, tenantId);
    expect(second.expired).toBe(1);
    expect(
      (await prisma.withTenant(accA, (tx) => tx.reservation.findUniqueOrThrow({ where: { id: res.id } }))).status,
    ).toBe('EXPIRED');
    await prisma.withTenant(accA, (tx) =>
      tx.tenantSettings.update({ where: { tenantId }, data: { paymentReviewExpiryMinutes: null } }),
    );
  });

  it('F11/F12: ventana de mes, anulación con nota de crédito, balance separado y corrida automática idempotente', async () => {
    await expect(billing.generateMonthlyFees(accA, { billingMonth: '2027-03' }, NOW)).rejects.toMatchObject({
      code: 'BILLING_MONTH_OUT_OF_RANGE',
    });
    await expect(billing.generateMonthlyFees(accA, { billingMonth: '2026-09' }, NOW)).rejects.toMatchObject({
      code: 'BILLING_MONTH_OUT_OF_RANGE',
    });
    await expect(
      billing.generateMonthlyFees(accA, { billingMonth: '2026-12', dueDate: '2027-02-01T00:00:00Z' }, NOW),
    ).rejects.toMatchObject({ code: 'DUE_DATE_OUT_OF_MONTH' });

    const run = await billing.generateMonthlyFees(accA, { billingMonth: '2026-12' }, NOW);
    expect(run.created).toBe(1);
    await expect(billing.voidMonthlyFees(accA, { billingMonth: '2026-12', reason: 'corto' })).rejects.toMatchObject({
      code: 'VOID_REASON_REQUIRED',
    });
    const voided = await billing.voidMonthlyFees(accA, { billingMonth: '2026-12', reason: 'Alícuota mal calculada' });
    expect(voided).toMatchObject({ voided: 1, voidedCents: 5000 });
    expect(await billing.voidMonthlyFees(accA, { billingMonth: '2026-12', reason: 'Alícuota mal calculada' })).toMatchObject({
      voided: 0,
    });
    // Re-running the generation does not resurrect the voided fee.
    expect((await billing.generateMonthlyFees(accA, { billingMonth: '2026-12' }, NOW)).created).toBe(0);
    expect(await audits('MONTHLY_FEES_VOIDED')).toHaveLength(2);

    const statement = await billing.getUnitStatement(accA, unitId, NOW);
    expect(statement.arrearsMonths).toBe(0);

    const balance = await billing.getMonthlyBalance(accA, 1, new Date());
    const row = balance.months[0]!;
    expect(row.billedCents).toBe(0); // fee netted by its credit note
    expect(row.collectedCents).toBe(row.collectedFeesCents + row.collectedReservationsCents + row.collectedManualCents);
    expect(row.collectedManualCents).toBeGreaterThanOrEqual(2500); // F1 manual cash payment
    expect(row.collectedReservationsCents).toBeGreaterThanOrEqual(2000); // F10 reservation payment
    expect(row.collectedFeesCents).toBeGreaterThan(0); // approved proofs without reservation

    // Scheduled run: opt-in per building, idempotent.
    expect(await billing.generateMonthlyFeesAllTenants(NOW, tenantId)).toBe(0);
    await prisma.withTenant(accA, (tx) =>
      tx.tenantSettings.update({ where: { tenantId }, data: { autoGenerateMonthlyFees: true } }),
    );
    expect(await billing.generateMonthlyFeesAllTenants(NOW, tenantId)).toBe(0); // 2026-12 already billed/voided
    expect(await billing.generateMonthlyFeesAllTenants(new Date('2027-01-05T12:00:00Z'), tenantId)).toBe(1);
    expect(await billing.generateMonthlyFeesAllTenants(new Date('2027-01-06T12:00:00Z'), tenantId)).toBe(0);
  });

  it('F13: multa de invitados no declarados idempotente y con monto', async () => {
    const res = await makeReservation('CONFIRMED');
    const quote = await visits.quoteUndeclaredGuests(accA, 3);
    expect(quote).toEqual({ count: 3, unitCents: 1000, totalCents: 3000 });
    const input = { unitId, reservationId: res.id, count: 3, idempotencyKey: 'form-1' };
    const first = await visits.registerUndeclaredGuests(accA, input);
    expect(first).toMatchObject({ chargedCents: 3000, duplicated: false });
    const retry = await visits.registerUndeclaredGuests(accA, input);
    expect(retry).toMatchObject({ chargedCents: 3000, duplicated: true, id: first.id });
    const charges = await prisma.withTenant(accA, (tx) =>
      tx.ledgerEntry.count({ where: { tenantId, reference: { startsWith: `UNDECLARED_GUEST:${res.id}` } } }),
    );
    expect(charges).toBe(1);
    // Another form (new key) is a new, intentional charge.
    await visits.registerUndeclaredGuests(accA, { ...input, idempotencyKey: 'form-2', count: 1 });
    await expect(visits.quoteUndeclaredGuests(accA, 0)).rejects.toMatchObject({ code: 'INVALID_GUEST_COUNT' });
  });
});
