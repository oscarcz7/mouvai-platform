import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { createProofFileStorage, type ProofFileStorage } from '../../common/storage/proof-file-storage.js';
import { AccessService } from '../access/access.service.js';
import { assertReservationInTenant, assertUnitInTenant } from '../../common/prisma/tenant-refs.js';
import { computeArrearsMonths, reservationLedgerRef } from './arrears.js';
import { assertProofFile, assertProofSize } from '../../common/security/upload-validation.js';
import {
  chargeCents,
  ensureCleaningCharge,
  syncExtraGuestCharge,
  syncRentalFeeCharge,
  upfrontCentsFromCharges,
} from './reservation-ledger.js';
import {
  assertMonthlyFeeWindow,
  monthlyFeeVoidRef,
  resolveMonthlyFeePeriod,
  summarizeCollectedBreakdown,
  summarizeMonthlyBalance,
} from './monthly-fees.js';
import { monthKeyInZone, monthStartUtc, shiftMonthKey } from '../../common/time/zoned-time.js';
import { JOB_QUEUE_TOKEN, type JobQueue, BILLING_NOTIFY_QUEUE } from '../../common/queue/job-queue.interface.js';
import {
  assertManualLedgerEntry,
  checkRecipient,
  isSameTransfer,
  validateProofFields,
} from './payment-proof-checks.js';

export interface ApproveProofOptions {
  /** F3: explicit confirmation to approve a possible duplicate. */
  confirmDuplicate?: boolean;
  /** F2: SUPERADMIN justification to approve a proof they registered themselves. */
  overrideReason?: string;
}

const INACTIVE_RESERVATION_STATUSES = ['EXPIRED', 'CANCELLED'];

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(AccessService) private readonly accessService?: AccessService,
    @Optional() @Inject(JOB_QUEUE_TOKEN) private readonly queue?: JobQueue,
  ) {}

  /** WS7/O7: almacenamiento de archivos de comprobantes detrás de una interfaz (hoy: BD). */
  private readonly proofFiles: ProofFileStorage = createProofFileStorage();

  /** F8: asks the messaging module (via the job queue) to notify the resident. Never blocks billing. */
  private async notifyResident(payload: {
    tenantId: string;
    proofId: string;
    kind: 'APPROVED' | 'REJECTED';
    reservationConfirmed?: boolean;
    outstandingCents?: number;
    anomaly?: string | null;
  }): Promise<void> {
    if (!this.queue) return;
    try {
      await this.queue.enqueue(BILLING_NOTIFY_QUEUE, payload);
    } catch (err) {
      this.logger.warn(
        JSON.stringify({ event: 'billing.notify_enqueue_failed', reason: err instanceof Error ? err.name : 'unknown' }),
      );
    }
  }

  /** Sequential receipt per tenant; call inside the transaction that records the payment. */
  private async issueReceipt(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      unitId: string;
      amountCents: number;
      paymentProofId: string | null;
      ledgerEntryIds: string[];
      now: Date;
    },
  ) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'receipt:' + params.tenantId}))`;
    const lastReceipt = await tx.collectionReceipt.findFirst({
      where: { tenantId: params.tenantId },
      orderBy: { sequenceNumber: 'desc' },
    });
    const nextSeq = (lastReceipt?.sequenceNumber ?? 0) + 1;
    const receiptCode = `REC-${String(nextSeq).padStart(6, '0')}`;
    const receipt = await tx.collectionReceipt.create({
      data: {
        id: generateUuidV7(params.now.getTime()),
        tenantId: params.tenantId,
        unitId: params.unitId,
        sequenceNumber: nextSeq,
        receiptCode,
        amountCents: params.amountCents,
        paymentProofId: params.paymentProofId,
        ledgerEntryIds: params.ledgerEntryIds,
        issuedAt: params.now,
      },
    });
    return { receipt, receiptCode };
  }

  private async recordAudit(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    action: string,
    entity: string,
    entityId: string,
    before: unknown,
    after: unknown,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        id: generateUuidV7(),
        tenantId: ctx.tenantId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action,
        entity,
        entityId,
        channel: ctx.channel,
        before: before ? (before as Prisma.InputJsonValue) : Prisma.JsonNull,
        after: after ? (after as Prisma.InputJsonValue) : Prisma.JsonNull,
      },
    });
  }

  /**
   * Returns a unit's statement: entries, current balance (>0 = owes), overdue monthly fee count, and deposit balance.
   */
  async getUnitStatement(ctx: TenantContext, unitId: string, now: Date = new Date()) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const [entries, deposit, settings] = await Promise.all([
        tx.ledgerEntry.findMany({
          where: { tenantId: ctx.tenantId, unitId },
          orderBy: { createdAt: 'desc' },
        }),
        tx.depositAccount.findUnique({
          where: { tenantId_unitId: { tenantId: ctx.tenantId, unitId } },
          include: { movements: { orderBy: { createdAt: 'desc' } } },
        }),
        tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } }),
      ]);

      const balanceCents = entries.reduce((sum, e) => sum + e.amountCents, 0);
      const arrearsMonths = this.computeArrearsMonths(entries, now);
      const depositBalanceCents = deposit?.balanceCents ?? 0;

      return {
        unitId,
        balanceCents,
        arrearsMonths,
        depositBalanceCents,
        depositRequiredCents: settings?.depositRequiredCents ?? 0,
        entries,
        depositMovements: deposit?.movements ?? [],
      };
    });
  }

  computeArrearsMonths(
    entries: Array<{ type: string; amountCents: number; dueDate: Date | null; reference?: string | null }>,
    now: Date,
  ): number {
    return computeArrearsMonths(entries, now);
  }

  async addLedgerEntry(
    ctx: TenantContext,
    input: {
      unitId: string;
      type:
        | 'MONTHLY_FEE'
        | 'CLEANING'
        | 'EXTRA_GUEST'
        | 'PARKING_OVERTIME'
        | 'DAMAGE'
        | 'PAYMENT'
        | 'ADJUSTMENT';
      amountCents: number;
      description: string;
      reference?: string;
      dueDate?: string;
    },
  ) {
    // Sign convention: charges are positive, payments negative, adjustments either way.
    if (!Number.isInteger(input.amountCents) || input.amountCents === 0) {
      throw new DomainError('INVALID_AMOUNT', 'El monto debe ser un entero distinto de 0 (centavos).', 422);
    }
    if (input.type === 'PAYMENT' && input.amountCents > 0) {
      throw new DomainError('INVALID_AMOUNT_SIGN', 'Un pago debe registrarse con monto negativo.', 422);
    }
    if (input.type !== 'PAYMENT' && input.type !== 'ADJUSTMENT' && input.amountCents < 0) {
      throw new DomainError('INVALID_AMOUNT_SIGN', 'Un cargo debe registrarse con monto positivo.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      await assertUnitInTenant(tx, ctx.tenantId, input.unitId);
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId: ctx.tenantId },
        select: { manualAdjustmentMaxCents: true },
      });
      // F1: reserved references, role, mandatory reason and cap for manual PAYMENT / ADJUSTMENT.
      assertManualLedgerEntry(input, { role: ctx.role }, { adjustmentMaxCents: settings?.manualAdjustmentMaxCents ?? 50000 });
      const now = new Date();
      const entry = await tx.ledgerEntry.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          type: input.type,
          amountCents: input.amountCents,
          description: input.description,
          reference: input.reference?.trim() || undefined,
          dueDate: input.dueDate ? new Date(input.dueDate) : null,
          source: 'MANUAL',
        },
      });
      let receiptCode: string | null = null;
      if (input.type === 'PAYMENT') {
        // A manual payment is money in: it must leave a sequential receipt.
        const issued = await this.issueReceipt(tx, {
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          amountCents: -input.amountCents,
          paymentProofId: null,
          ledgerEntryIds: [entry.id],
          now,
        });
        receiptCode = issued.receiptCode;
      }
      await this.recordAudit(tx, ctx, 'LEDGER_ENTRY_CREATED', 'LedgerEntry', entry.id, null, {
        ...entry,
        ...(receiptCode ? { receiptCode } : {}),
      });
      return receiptCode ? { ...entry, receiptCode } : entry;
    });
  }

  /**
   * Generates the MONTHLY_FEE charge of every active unit for `billingMonth` (idempotent per unit/month).
   * When omitted, the month is the building's current month (tenant.timezone) and the due date is
   * `TenantSettings.monthlyFeeDueDay` of that month at 23:59:59 local time.
   */
  async generateMonthlyFees(
    ctx: TenantContext,
    input: { billingMonth?: string; dueDate?: string } = {},
    now: Date = new Date(),
  ) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const [tenant, settings] = await Promise.all([
        tx.tenant.findUnique({ where: { id: ctx.tenantId }, select: { timezone: true } }),
        tx.tenantSettings.findUnique({ where: { tenantId: ctx.tenantId } }),
      ]);
      if (!tenant) {
        throw new DomainError('TENANT_NOT_FOUND', 'Edificio no encontrado.', 404);
      }
      const { billingMonth, dueDate } = resolveMonthlyFeePeriod({
        billingMonth: input.billingMonth,
        dueDate: input.dueDate,
        timeZone: tenant.timezone,
        dueDay: settings?.monthlyFeeDueDay,
        now,
      });
      assertMonthlyFeeWindow({ billingMonth, dueDate }, tenant.timezone, now, input.dueDate !== undefined);

      // Serialize per (tenant, month): concurrent runs would both pass the "exists" check.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`monthly-fees:${ctx.tenantId}:${billingMonth}`}))`;
      const units = await tx.unit.findMany({
        where: { tenantId: ctx.tenantId, isActive: true, monthlyFeeCents: { gt: 0 } },
      });
      let created = 0;
      for (const unit of units) {
        const ref = `MONTHLY_FEE:${billingMonth}:${unit.id}`;
        const exists = await tx.ledgerEntry.findFirst({
          where: { tenantId: ctx.tenantId, unitId: unit.id, reference: ref },
        });
        if (!exists) {
          await tx.ledgerEntry.create({
            data: {
              id: generateUuidV7(),
              tenantId: ctx.tenantId,
              unitId: unit.id,
              type: 'MONTHLY_FEE',
              amountCents: unit.monthlyFeeCents,
              description: `Alícuota mensual ${billingMonth}`,
              reference: ref,
              dueDate,
            },
          });
          created++;
        }
      }
      await this.recordAudit(tx, ctx, 'MONTHLY_FEES_GENERATED', 'Billing', ctx.tenantId, null, {
        billingMonth,
        dueDate: dueDate.toISOString(),
        created,
      });
      return { billingMonth, dueDate: dueDate.toISOString(), created };
    });
  }

  /**
   * F12: audited annulment of a monthly-fee run. Posts a credit note (negative ADJUSTMENT referenced
   * `MONTHLY_FEE_VOID:<month>:<unit>`) per fee of that month; idempotent. Re-running generation for the
   * same month does not recreate the voided fees (their references still exist).
   */
  async voidMonthlyFees(ctx: TenantContext, input: { billingMonth: string; reason: string }) {
    const reason = (input.reason ?? '').trim();
    if (reason.length < 10) {
      throw new DomainError('VOID_REASON_REQUIRED', 'Indica el motivo de la anulación (mínimo 10 caracteres).', 422);
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.billingMonth)) {
      throw new DomainError('INVALID_BILLING_MONTH', 'El mes de facturación debe tener formato AAAA-MM.', 422);
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`monthly-fees:${ctx.tenantId}:${input.billingMonth}`}))`;
      const fees = await tx.ledgerEntry.findMany({
        where: {
          tenantId: ctx.tenantId,
          type: 'MONTHLY_FEE',
          reference: { startsWith: `MONTHLY_FEE:${input.billingMonth}:` },
        },
      });
      let voided = 0;
      let voidedCents = 0;
      for (const fee of fees) {
        const ref = monthlyFeeVoidRef(input.billingMonth, fee.unitId);
        const exists = await tx.ledgerEntry.findFirst({
          where: { tenantId: ctx.tenantId, unitId: fee.unitId, reference: ref },
          select: { id: true },
        });
        if (exists) continue;
        await tx.ledgerEntry.create({
          data: {
            id: generateUuidV7(),
            tenantId: ctx.tenantId,
            unitId: fee.unitId,
            type: 'ADJUSTMENT',
            amountCents: -fee.amountCents,
            description: `Nota de crédito alícuota ${input.billingMonth}: ${reason}`.slice(0, 500),
            reference: ref,
            source: 'SYSTEM',
          },
        });
        voided++;
        voidedCents += fee.amountCents;
      }
      await this.recordAudit(tx, ctx, 'MONTHLY_FEES_VOIDED', 'Billing', ctx.tenantId, null, {
        billingMonth: input.billingMonth,
        reason,
        voided,
        voidedCents,
      });
      return { billingMonth: input.billingMonth, voided, voidedCents };
    });
  }

  /** F12: scheduled run for buildings with `autoGenerateMonthlyFees` (idempotent per unit/month). */
  async generateMonthlyFeesAllTenants(now: Date = new Date(), onlyTenantId?: string): Promise<number> {
    // tenant_settings is under RLS: read each building's flag inside its own tenant context.
    const tenants = await this.prisma.tenant.findMany({
      where: onlyTenantId ? { id: onlyTenantId } : {},
      select: { id: true },
    });
    const rows: Array<{ tenantId: string }> = [];
    for (const t of tenants) {
      const settings = await this.prisma.withTenant(
        { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' },
        (tx) =>
          tx.tenantSettings.findUnique({ where: { tenantId: t.id }, select: { autoGenerateMonthlyFees: true } }),
      );
      if (settings?.autoGenerateMonthlyFees) rows.push({ tenantId: t.id });
    }
    let total = 0;
    for (const { tenantId } of rows) {
      try {
        const res = await this.generateMonthlyFees(
          { tenantId, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' },
          {},
          now,
        );
        total += res.created;
      } catch (err) {
        this.logger.warn(
          JSON.stringify({
            event: 'billing.monthly_fees_failed',
            tenantId,
            code: err instanceof DomainError ? err.code : 'UNKNOWN',
          }),
        );
      }
    }
    return total;
  }

  /**
   * Building balance for the last `months` months (building timezone): MONTHLY_FEE billed per billing
   * month vs PAYMENT collected per month of registration. Amounts in cents (collected is positive).
   */
  async getMonthlyBalance(ctx: TenantContext, months = 6, now: Date = new Date()) {
    const count = Math.min(24, Math.max(1, Math.trunc(months)));
    return this.prisma.withTenant(ctx, async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: ctx.tenantId }, select: { timezone: true } });
      if (!tenant) {
        throw new DomainError('TENANT_NOT_FOUND', 'Edificio no encontrado.', 404);
      }
      const currentMonth = monthKeyInZone(now, tenant.timezone);
      const monthKeys = Array.from({ length: count }, (_, i) => shiftMonthKey(currentMonth, i - (count - 1)));
      const from = monthStartUtc(monthKeys[0]!, tenant.timezone);
      const to = monthStartUtc(shiftMonthKey(currentMonth, 1), tenant.timezone);
      const [fees, payments] = await Promise.all([
        tx.ledgerEntry.findMany({
          where: {
            tenantId: ctx.tenantId,
            OR: monthKeys.flatMap((m) => [
              { type: 'MONTHLY_FEE' as const, reference: { startsWith: `MONTHLY_FEE:${m}:` } },
              { type: 'ADJUSTMENT' as const, reference: { startsWith: `MONTHLY_FEE_VOID:${m}:` } },
            ]),
          },
          select: { type: true, amountCents: true, reference: true, dueDate: true, createdAt: true },
        }),
        tx.ledgerEntry.findMany({
          where: { tenantId: ctx.tenantId, type: 'PAYMENT', createdAt: { gte: from, lt: to } },
          select: {
            type: true,
            amountCents: true,
            reference: true,
            dueDate: true,
            createdAt: true,
            description: true,
            source: true,
          },
        }),
      ]);
      const breakdown = summarizeCollectedBreakdown(payments, monthKeys, tenant.timezone);
      return {
        timezone: tenant.timezone,
        months: summarizeMonthlyBalance([...fees, ...payments], monthKeys, tenant.timezone).map((row) => ({
          ...row,
          // F11: fees vs reservations vs manual entries.
          collectedFeesCents: breakdown.get(row.month)?.feesCents ?? 0,
          collectedReservationsCents: breakdown.get(row.month)?.reservationsCents ?? 0,
          collectedManualCents: breakdown.get(row.month)?.manualCents ?? 0,
        })),
      };
    });
  }

  async recordDepositMovement(
    ctx: TenantContext,
    input: {
      unitId: string;
      type: 'DEPOSIT' | 'DEDUCTION' | 'REFUND';
      amountCents: number;
      reason: string;
      evidenceKey?: string;
    },
  ) {
    if (input.amountCents <= 0) {
      throw new DomainError('INVALID_AMOUNT', 'El monto debe ser mayor a 0.', 422);
    }
    if (!input.reason.trim()) {
      throw new DomainError('REASON_REQUIRED', 'Debes indicar un motivo.', 422);
    }

    return this.prisma.withTenant(ctx, async (tx) => {
      await assertUnitInTenant(tx, ctx.tenantId, input.unitId);
      let account = await tx.depositAccount.findUnique({
        where: { tenantId_unitId: { tenantId: ctx.tenantId, unitId: input.unitId } },
      });
      if (!account) {
        account = await tx.depositAccount.create({
          data: {
            id: generateUuidV7(),
            tenantId: ctx.tenantId,
            unitId: input.unitId,
            balanceCents: 0,
          },
        });
      }

      const delta = input.type === 'DEPOSIT' ? input.amountCents : -input.amountCents;
      // Lock the account row so concurrent movements cannot lose updates.
      await tx.$queryRaw`SELECT id FROM deposit_accounts WHERE id = ${account.id}::uuid FOR UPDATE`;
      const locked = await tx.depositAccount.findUniqueOrThrow({ where: { id: account.id } });
      if (locked.balanceCents + delta < 0) {
        // Never clamp silently: balance must always equal the sum of movements.
        throw new DomainError(
          'DEPOSIT_INSUFFICIENT_BALANCE',
          `El movimiento excede el saldo de la garantía (saldo actual: ${locked.balanceCents} centavos).`,
          422,
        );
      }

      const movement = await tx.depositMovement.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          depositAccountId: account.id,
          type: input.type,
          amountCents: input.amountCents,
          reason: input.reason.trim(),
          evidenceKey: input.evidenceKey,
        },
      });

      const updated = await tx.depositAccount.update({
        where: { id: account.id },
        data: { balanceCents: { increment: delta } },
      });

      await this.recordAudit(
        tx,
        ctx,
        `DEPOSIT_${input.type}`,
        'DepositAccount',
        account.id,
        { balanceCents: locked.balanceCents },
        { balanceCents: updated.balanceCents, reason: input.reason },
      );

      return { account: updated, movement };
    });
  }

  async listPaymentProofs(
    ctx: TenantContext,
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    now: Date = new Date(),
  ) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const proofs = await tx.paymentProof.findMany({
        where: { tenantId: ctx.tenantId, ...(status ? { status } : {}) },
        orderBy: { createdAt: 'desc' },
      });
      if (proofs.length === 0) return [];
      const [fileByProofId, settings] = await Promise.all([
        this.proofFiles.mimeTypes(tx, ctx.tenantId, proofs.map((p) => p.id)),
        tx.tenantSettings.findUnique({
          where: { tenantId: ctx.tenantId },
          select: { paymentReviewSlaMinutes: true },
        }),
      ]);
      const sla = settings?.paymentReviewSlaMinutes ?? 720;
      return proofs.map((p) => {
        const waitingMinutes =
          p.status === 'PENDING' ? Math.max(0, Math.floor((now.getTime() - p.createdAt.getTime()) / 60_000)) : 0;
        return {
          ...p,
          hasFile: fileByProofId.has(p.id),
          fileMimeType: fileByProofId.get(p.id) ?? null,
          // F2: the UI hides "Aprobar" (or asks for a justification) on the actor's own proofs.
          submittedByMe: Boolean(p.submittedBy) && p.submittedBy === ctx.actorId,
          // F3: a duplicate only matters while the original is not rejected (approve re-checks).
          isPossibleDuplicate: Boolean(p.duplicateOfId),
          // F9: pending proofs waiting longer than the configured SLA.
          overSla: p.status === 'PENDING' && waitingMinutes > sla,
          waitingMinutes,
        };
      });
    });
  }

  /** F6: raw bytes of the proof image/PDF. Every access is audited (PII: bank data of a resident). */
  async getPaymentProofFile(
    ctx: TenantContext,
    proofId: string,
  ): Promise<{ mimeType: string; content: Buffer } | null> {
    return this.prisma.withTenant(ctx, async (tx) => {
      const file = await this.proofFiles.get(tx, ctx.tenantId, proofId);
      if (!file) return null;
      await this.recordAudit(tx, ctx, 'PAYMENT_PROOF_FILE_VIEWED', 'PaymentProof', proofId, null, {
        mimeType: file.mimeType,
      });
      return { mimeType: file.mimeType, content: file.content };
    });
  }

  async submitPaymentProof(
    ctx: TenantContext,
    input: {
      unitId: string;
      reservationId?: string;
      fileKey: string;
      bank: string;
      amountCents: number;
      transferDate: string;
      reference: string;
      extractedBy?: 'HUMAN' | 'AI';
      fileBase64?: string;
      fileMimeType?: string;
      /** F6: already-downloaded file (WhatsApp); stored in the same transaction as the proof. */
      file?: { data: Buffer; mimeType: string };
      /** F4: beneficiary read from the proof. */
      recipientAccount?: string | null;
      recipientName?: string | null;
    },
    now: Date = new Date(),
  ) {
    // F5: amount, date and reference are validated here (DomainError 422), never a 500.
    const { transferDate, reference } = validateProofFields(input, now);
    // The file (allowed type, real signature, size) is validated before touching the database.
    let proofBytes: Buffer | null = null;
    let proofMime = 'image/jpeg';
    if (input.file) {
      proofBytes = input.file.data;
      assertProofSize(proofBytes);
      proofMime = assertProofFile(proofBytes, input.file.mimeType);
    } else if (input.fileBase64) {
      proofBytes = Buffer.from(input.fileBase64, 'base64');
      assertProofSize(proofBytes);
      proofMime = assertProofFile(proofBytes, input.fileMimeType ?? 'image/jpeg');
    }
    return this.prisma.withTenant(ctx, async (tx) => {
      await assertUnitInTenant(tx, ctx.tenantId, input.unitId);
      if (input.reservationId) {
        const reservation = await assertReservationInTenant(tx, ctx.tenantId, input.reservationId);
        if (reservation.unitId !== input.unitId) {
          throw new DomainError('PAYMENT_PROOF_UNIT_MISMATCH', 'La reserva no pertenece a esa unidad.', 409);
        }
      }
      const tenant = await tx.tenant.findUnique({
        where: { id: ctx.tenantId },
        select: { timezone: true, bankAccounts: true },
      });
      const timeZone = tenant?.timezone ?? 'America/Guayaquil';

      // F3: same normalized reference + amount + building day, ignoring rejected proofs.
      const DAY = 86_400_000;
      const candidates = await tx.paymentProof.findMany({
        where: {
          tenantId: ctx.tenantId,
          amountCents: input.amountCents,
          status: { not: 'REJECTED' },
          transferDate: { gte: new Date(transferDate.getTime() - 2 * DAY), lte: new Date(transferDate.getTime() + 2 * DAY) },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: { id: true, reference: true, amountCents: true, transferDate: true },
      });
      const duplicate = candidates.find((c) =>
        isSameTransfer(c, { reference, amountCents: input.amountCents, transferDate }, timeZone),
      );

      // F4: beneficiary vs the building's configured bank accounts (flag for review, never auto-reject).
      const reviewFlags: string[] = [];
      if (duplicate) reviewFlags.push('POSSIBLE_DUPLICATE');
      const readRecipient = Boolean(input.recipientAccount || input.recipientName);
      if (readRecipient || input.extractedBy === 'AI') {
        const check = checkRecipient(tenant?.bankAccounts, {
          recipientAccount: input.recipientAccount,
          recipientName: input.recipientName,
        });
        if (check === 'MISMATCH') reviewFlags.push('RECIPIENT_MISMATCH');
        else if (check === 'UNVERIFIED') reviewFlags.push('RECIPIENT_UNVERIFIED');
      }

      const proof = await tx.paymentProof.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          unitId: input.unitId,
          reservationId: input.reservationId ?? null,
          fileKey: input.fileKey,
          bank: input.bank.trim(),
          amountCents: input.amountCents,
          transferDate,
          reference,
          extractedBy: input.extractedBy ?? 'HUMAN',
          status: 'PENDING',
          submittedBy: ctx.actorId,
          duplicateOfId: duplicate?.id ?? null,
          reviewFlags,
        },
      });

      // F6: proof and file are one unit of work; a file that cannot be stored aborts everything.
      if (proofBytes) {
        await this.proofFiles.put(tx, {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          proofId: proof.id,
          mimeType: proofMime,
          content: Buffer.from(proofBytes),
        });
      }

      if (input.reservationId) {
        await tx.reservation.updateMany({
          where: {
            id: input.reservationId,
            tenantId: ctx.tenantId,
            status: 'PENDING_PAYMENT',
          },
          data: { status: 'IN_REVIEW' },
        });
      }

      await this.recordAudit(tx, ctx, 'PAYMENT_PROOF_SUBMITTED', 'PaymentProof', proof.id, null, {
        amountCents: proof.amountCents,
        reference: proof.reference,
        possibleDuplicate: Boolean(duplicate),
        duplicateOfId: duplicate?.id ?? null,
        reviewFlags,
      });

      return { proof, possibleDuplicate: Boolean(duplicate), reviewFlags };
    });
  }

  /**
   * Accountant approves a payment proof:
   * 1) Marks proof APPROVED (F2 no self-approval, F3 duplicate confirmation)
   * 2) Inserts LedgerEntry(PAYMENT)
   * 3) Emits sequential CollectionReceipt per tenant
   * 4) Confirms linked reservation (IN_REVIEW -> CONFIRMED); an expired/cancelled reservation is flagged (F10)
   */
  async approvePaymentProof(
    ctx: TenantContext,
    proofId: string,
    now: Date = new Date(),
    options: ApproveProofOptions = {},
  ) {
    const result = await this.prisma.withTenant(ctx, async (tx) => {
      const proof = await tx.paymentProof.findFirst({
        where: { id: proofId, tenantId: ctx.tenantId },
      });
      if (!proof) {
        throw new DomainError('PAYMENT_PROOF_NOT_FOUND', 'Comprobante no encontrado.', 404);
      }
      if (proof.status !== 'PENDING') {
        throw new DomainError('PAYMENT_PROOF_ALREADY_REVIEWED', 'Este comprobante ya fue revisado.', 409);
      }

      // F2: separation of duties. Only a SUPERADMIN with an audited reason can approve their own proof.
      let selfApprovalReason: string | null = null;
      if (proof.submittedBy && proof.submittedBy === ctx.actorId) {
        const reason = options.overrideReason?.trim() ?? '';
        if (ctx.role !== 'SUPERADMIN') {
          throw new DomainError(
            'SELF_APPROVAL_FORBIDDEN',
            'No puedes aprobar un comprobante que tú registraste. Pide a otra persona que lo revise.',
            403,
          );
        }
        if (reason.length < 10) {
          throw new DomainError(
            'SELF_APPROVAL_REASON_REQUIRED',
            'Para aprobar tu propio comprobante indica el motivo (mínimo 10 caracteres).',
            403,
          );
        }
        selfApprovalReason = reason;
      }

      // F3: a possible duplicate needs an explicit confirmation (unless the original was rejected).
      if (proof.duplicateOfId && !options.confirmDuplicate) {
        const original = await tx.paymentProof.findFirst({
          where: { id: proof.duplicateOfId, tenantId: ctx.tenantId },
          select: { status: true },
        });
        if (original && original.status !== 'REJECTED') {
          throw new DomainError(
            'PAYMENT_PROOF_POSSIBLE_DUPLICATE',
            'Este comprobante parece duplicado de otro ya registrado. Confirma explícitamente para aprobarlo.',
            409,
          );
        }
      }

      const linkedReservation = proof.reservationId
        ? await tx.reservation.findFirst({
            where: { id: proof.reservationId, tenantId: ctx.tenantId },
            select: { id: true, unitId: true, totalCents: true, charges: true, status: true },
          })
        : null;
      if (proof.reservationId && !linkedReservation) {
        throw new DomainError('RESERVATION_NOT_FOUND', 'La reserva vinculada al comprobante no existe.', 404);
      }
      if (linkedReservation && linkedReservation.unitId !== proof.unitId) {
        throw new DomainError(
          'PAYMENT_PROOF_UNIT_MISMATCH',
          'El comprobante pertenece a una unidad distinta a la de la reserva.',
          409,
        );
      }
      // F10: money for a reservation that no longer exists as such is recorded, never lost, and flagged.
      const anomaly =
        linkedReservation && INACTIVE_RESERVATION_STATUSES.includes(linkedReservation.status)
          ? `RESERVATION_${linkedReservation.status}`
          : null;

      // Atomic PENDING -> APPROVED: two accountants approving at once cannot both succeed.
      const transition = await tx.paymentProof.updateMany({
        where: { id: proof.id, tenantId: ctx.tenantId, status: 'PENDING' },
        data: {
          status: 'APPROVED',
          reviewedBy: ctx.actorId,
          reviewedAt: now,
          ...(anomaly ? { paymentAnomaly: anomaly } : {}),
        },
      });
      if (transition.count !== 1) {
        throw new DomainError('PAYMENT_PROOF_ALREADY_REVIEWED', 'Este comprobante ya fue revisado.', 409);
      }
      const updatedProof = await tx.paymentProof.findUniqueOrThrow({ where: { id: proof.id } });

      const paymentEntry = await tx.ledgerEntry.create({
        data: {
          id: generateUuidV7(now.getTime()),
          tenantId: ctx.tenantId,
          unitId: proof.unitId,
          type: 'PAYMENT',
          amountCents: -proof.amountCents,
          description: `Pago aprobado (${proof.bank} · Ref. ${proof.reference})`,
          // Reservation payments are tagged so they net against that reservation's charges
          // and never silently cover monthly fees (R04).
          reference: linkedReservation ? reservationLedgerRef(linkedReservation.id) : proof.reference,
          source: 'PROOF',
        },
      });

      // Sequential receipt number per tenant (serialized per tenant within this transaction)
      const { receipt, receiptCode } = await this.issueReceipt(tx, {
        tenantId: ctx.tenantId,
        unitId: proof.unitId,
        amountCents: proof.amountCents,
        paymentProofId: proof.id,
        ledgerEntryIds: [paymentEntry.id],
        now,
      });

      if (linkedReservation && !anomaly) {
        await ensureCleaningCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: proof.unitId,
          reservationId: linkedReservation.id,
          cleaningCents: chargeCents(linkedReservation.charges, 'CLEANING'),
          now,
        });
        await syncRentalFeeCharge(tx, {
          tenantId: ctx.tenantId,
          unitId: proof.unitId,
          reservationId: linkedReservation.id,
          targetCents: chargeCents(linkedReservation.charges, 'RENTAL_FEE'),
          now,
        });
      }

      // Only confirm the reservation once approved payments cover its total.
      let reservationConfirmed = false;
      let outstandingCents = 0;
      if (linkedReservation && !anomaly) {
        const paid = await tx.paymentProof.aggregate({
          where: { tenantId: ctx.tenantId, reservationId: linkedReservation.id, status: 'APPROVED' },
          _sum: { amountCents: true },
        });
        // C03: only the cleaning fee is paid upfront; extra guests (C01) go to the unit account.
        const upfrontCents = upfrontCentsFromCharges(linkedReservation.charges, linkedReservation.totalCents);
        outstandingCents = Math.max(0, upfrontCents - (paid._sum.amountCents ?? 0));
      }
      if (linkedReservation && !anomaly && outstandingCents === 0) {
        const resUpdate = await tx.reservation.updateMany({
          where: {
            id: linkedReservation.id,
            tenantId: ctx.tenantId,
            status: { in: ['PENDING_PAYMENT', 'IN_REVIEW'] },
          },
          data: { status: 'CONFIRMED', holdExpiresAt: null },
        });
        reservationConfirmed = resUpdate.count > 0;
        if (reservationConfirmed && this.accessService) {
          await this.accessService.issueCredentialForReservationInTx(tx, ctx, linkedReservation.id, now);
        }
      }

      await this.recordAudit(
        tx,
        ctx,
        'PAYMENT_PROOF_APPROVED',
        'PaymentProof',
        proof.id,
        { status: 'PENDING' },
        {
          status: 'APPROVED',
          receiptCode,
          reservationId: proof.reservationId,
          reservationConfirmed,
          outstandingCents,
          reviewFlags: proof.reviewFlags,
          duplicateConfirmed: Boolean(proof.duplicateOfId && options.confirmDuplicate),
          ...(selfApprovalReason ? { selfApproval: true, selfApprovalReason } : {}),
          ...(anomaly ? { anomaly } : {}),
        },
      );
      if (anomaly) {
        // F10: dedicated audit row so the accountant can find money that landed on a dead reservation.
        await this.recordAudit(
          tx,
          ctx,
          'PAYMENT_ON_INACTIVE_RESERVATION',
          'PaymentProof',
          proof.id,
          null,
          { anomaly, reservationId: proof.reservationId, amountCents: proof.amountCents, receiptCode },
        );
      }

      return {
        proof: updatedProof,
        paymentEntry,
        receipt,
        reservationConfirmed,
        outstandingCents,
        anomaly,
      };
    });

    if (result.anomaly) {
      this.logger.warn(
        JSON.stringify({
          event: 'billing.payment_on_inactive_reservation',
          tenantId: ctx.tenantId,
          proofId: proofId,
          anomaly: result.anomaly,
        }),
      );
    }
    // F8: tell the resident (after commit, best effort).
    await this.notifyResident({
      tenantId: ctx.tenantId,
      proofId,
      kind: 'APPROVED',
      reservationConfirmed: result.reservationConfirmed,
      outstandingCents: result.outstandingCents,
      anomaly: result.anomaly,
    });
    return result;
  }

  async rejectPaymentProof(
    ctx: TenantContext,
    proofId: string,
    reason: string,
    now: Date = new Date(),
  ) {
    if (!reason.trim()) {
      throw new DomainError('REJECTION_REASON_REQUIRED', 'Debes indicar el motivo del rechazo.', 422);
    }
    const updated = await this.prisma.withTenant(ctx, async (tx) => {
      const proof = await tx.paymentProof.findFirst({
        where: { id: proofId, tenantId: ctx.tenantId },
      });
      if (!proof) {
        throw new DomainError('PAYMENT_PROOF_NOT_FOUND', 'Comprobante no encontrado.', 404);
      }

      if (proof.status !== 'PENDING') {
        // An APPROVED proof already produced a PAYMENT entry and receipt; rejecting it would
        // leave the books inconsistent. Reversals must go through an explicit adjustment.
        throw new DomainError('PAYMENT_PROOF_ALREADY_REVIEWED', 'Este comprobante ya fue revisado.', 409);
      }
      const rejected = await tx.paymentProof.updateMany({
        where: { id: proof.id, tenantId: ctx.tenantId, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          rejectionReason: reason.trim(),
          reviewedBy: ctx.actorId,
          reviewedAt: now,
        },
      });
      if (rejected.count !== 1) {
        throw new DomainError('PAYMENT_PROOF_ALREADY_REVIEWED', 'Este comprobante ya fue revisado.', 409);
      }
      const updated = await tx.paymentProof.findUniqueOrThrow({ where: { id: proof.id } });

      let reservationReverted = false;
      let holdExpiresAt: Date | null = null;
      if (proof.reservationId) {
        // F8: back to PENDING_PAYMENT only when no other proof is waiting for review, and with a
        // fresh hold window so the resident can pay again before the slot is released.
        const stillPending = await tx.paymentProof.count({
          where: {
            tenantId: ctx.tenantId,
            reservationId: proof.reservationId,
            status: 'PENDING',
            id: { not: proof.id },
          },
        });
        if (stillPending === 0) {
          const settings = await tx.tenantSettings.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { paymentProofDeadlineMinutes: true },
          });
          holdExpiresAt = new Date(now.getTime() + (settings?.paymentProofDeadlineMinutes ?? 60) * 60_000);
          const res = await tx.reservation.updateMany({
            where: { id: proof.reservationId, tenantId: ctx.tenantId, status: 'IN_REVIEW' },
            data: { status: 'PENDING_PAYMENT', holdExpiresAt },
          });
          reservationReverted = res.count > 0;
        }
      }

      await this.recordAudit(
        tx,
        ctx,
        'PAYMENT_PROOF_REJECTED',
        'PaymentProof',
        proof.id,
        { status: proof.status },
        {
          status: 'REJECTED',
          reason: reason.trim(),
          reservationReverted,
          holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
        },
      );

      return updated;
    });
    await this.notifyResident({ tenantId: ctx.tenantId, proofId, kind: 'REJECTED' });
    return updated;
  }

  /**
   * F9: staff alert for proofs pending longer than `paymentReviewSlaMinutes` (one audit row per proof)
   * and, when `paymentReviewExpiryMinutes` is set, release of IN_REVIEW reservations that nobody reviewed.
   * Returns `{ alerts, expired }`.
   */
  async sweepPaymentReviewSla(
    now: Date = new Date(),
    onlyTenantId?: string,
  ): Promise<{ alerts: number; expired: number }> {
    const tenants = await this.prisma.tenant.findMany({
      where: onlyTenantId ? { id: onlyTenantId } : {},
      select: { id: true },
    });
    let alerts = 0;
    let expired = 0;
    for (const t of tenants) {
      const ctx: TenantContext = { tenantId: t.id, actorType: 'SYSTEM', actorId: 'scheduler', channel: 'SYSTEM' };
      const res = await this.prisma.withTenant(ctx, async (tx) => {
        const settings = await tx.tenantSettings.findUnique({
          where: { tenantId: t.id },
          select: { paymentReviewSlaMinutes: true, paymentReviewExpiryMinutes: true },
        });
        if (!settings) return { alerts: 0, expired: 0 };
        const slaCutoff = new Date(now.getTime() - settings.paymentReviewSlaMinutes * 60_000);
        const late = await tx.paymentProof.findMany({
          where: { tenantId: t.id, status: 'PENDING', createdAt: { lte: slaCutoff } },
          select: { id: true, createdAt: true },
        });
        let newAlerts = 0;
        if (late.length > 0) {
          const already = await tx.auditLog.findMany({
            where: {
              tenantId: t.id,
              action: 'PAYMENT_REVIEW_SLA_BREACHED',
              entityId: { in: late.map((p) => p.id) },
            },
            select: { entityId: true },
          });
          const seen = new Set(already.map((a) => a.entityId));
          for (const p of late) {
            if (seen.has(p.id)) continue;
            await this.recordAudit(tx, ctx, 'PAYMENT_REVIEW_SLA_BREACHED', 'PaymentProof', p.id, null, {
              slaMinutes: settings.paymentReviewSlaMinutes,
              waitingMinutes: Math.floor((now.getTime() - p.createdAt.getTime()) / 60_000),
            });
            newAlerts++;
          }
        }

        let newExpired = 0;
        if (settings.paymentReviewExpiryMinutes) {
          const expiryCutoff = new Date(now.getTime() - settings.paymentReviewExpiryMinutes * 60_000);
          // Reservations whose pending proofs are all older than the cutoff.
          const pending = await tx.paymentProof.findMany({
            where: { tenantId: t.id, status: 'PENDING', reservationId: { not: null } },
            select: { reservationId: true, createdAt: true },
          });
          const newest = new Map<string, number>();
          for (const p of pending) {
            const id = p.reservationId!;
            newest.set(id, Math.max(newest.get(id) ?? 0, p.createdAt.getTime()));
          }
          const staleIds = [...newest].filter(([, ts]) => ts <= expiryCutoff.getTime()).map(([id]) => id);
          const stale =
            staleIds.length === 0
              ? []
              : await tx.reservation.findMany({
                  where: { tenantId: t.id, status: 'IN_REVIEW', id: { in: staleIds } },
                  select: { id: true, unitId: true },
                });
          for (const r of stale) {
            const upd = await tx.reservation.updateMany({
              where: { id: r.id, tenantId: t.id, status: 'IN_REVIEW' },
              data: { status: 'EXPIRED', holdExpiresAt: null },
            });
            if (upd.count === 0) continue;
            if (r.unitId) {
              await syncExtraGuestCharge(tx, {
                tenantId: t.id,
                unitId: r.unitId,
                reservationId: r.id,
                targetCents: 0,
                now,
              });
            }
            await this.recordAudit(
              tx,
              ctx,
              'RESERVATION_EXPIRED',
              'Reservation',
              r.id,
              { status: 'IN_REVIEW' },
              { status: 'EXPIRED', reason: 'PAYMENT_REVIEW_EXPIRED' },
            );
            newExpired++;
          }
        }
        return { alerts: newAlerts, expired: newExpired };
      });
      alerts += res.alerts;
      expired += res.expired;
      if (res.alerts > 0 || res.expired > 0) {
        this.logger.warn(
          JSON.stringify({ event: 'billing.review_sla', tenantId: t.id, alerts: res.alerts, expired: res.expired }),
        );
      }
    }
    return { alerts, expired };
  }
}
