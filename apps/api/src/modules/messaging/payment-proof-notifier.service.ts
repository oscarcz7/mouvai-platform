import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  BILLING_NOTIFY_QUEUE,
  JOB_QUEUE_TOKEN,
  type JobQueue,
} from '../../common/queue/job-queue.interface.js';
import { WaPolicyService } from './wa-policy.service.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp-client.js';

export interface ProofReviewedJob {
  tenantId: string;
  proofId: string;
  kind: 'APPROVED' | 'REJECTED';
  reservationConfirmed?: boolean;
  outstandingCents?: number;
  anomaly?: string | null;
  [key: string]: unknown;
}

const usd = (cents: number) => `USD ${(cents / 100).toFixed(2)}`;

/**
 * WS2/F8: tells the resident over WhatsApp when a payment proof is approved or rejected. Billing only
 * enqueues a job (no dependency on messaging); this worker reuses the existing WhatsApp sender.
 * Free-form text only works inside Meta's 24h window (WS5/W3 falls back to an approved template): a failed
 * send is audited, never retried forever and never undoes the review.
 */
@Injectable()
export class PaymentProofNotifier implements OnApplicationBootstrap {
  private readonly logger = new Logger(PaymentProofNotifier.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(WHATSAPP_SENDER) private readonly sender: WhatsAppSender,
    @Optional() @Inject(WaPolicyService) private readonly policy?: WaPolicyService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.work<ProofReviewedJob>(BILLING_NOTIFY_QUEUE, async (job) => {
        await this.handle(job);
      });
    } catch (err) {
      this.logger.error(
        JSON.stringify({ event: 'notifier.init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /** Builds the resident message (pure, exported through the instance for tests). */
  buildMessage(params: {
    job: ProofReviewedJob;
    amountCents: number;
    amenityName: string | null;
    rejectionReason: string | null;
    receiptCode: string | null;
    holdExpiresAt: Date | null;
    reservationStatus: string | null;
    timeZone: string;
  }): string {
    const { job, amountCents, amenityName, rejectionReason, receiptCode, holdExpiresAt, reservationStatus, timeZone } =
      params;
    if (job.kind === 'APPROVED') {
      let text = `Aprobamos tu pago de ${usd(amountCents)}${receiptCode ? ` (recibo ${receiptCode})` : ''}. `;
      if (job.anomaly) {
        text +=
          'Tu reserva ya no estaba vigente, así que no se confirmó. Administración se comunicará contigo para aplicar o devolver el pago.';
      } else if (amenityName && job.reservationConfirmed) {
        text += `Tu reserva de ${amenityName} quedó confirmada.`;
      } else if (amenityName && (job.outstandingCents ?? 0) > 0) {
        text += `Aún faltan ${usd(job.outstandingCents ?? 0)} para confirmar tu reserva de ${amenityName}.`;
      } else {
        text += 'Gracias.';
      }
      return text.trim();
    }
    let text = `No pudimos aprobar tu comprobante de ${usd(amountCents)}.`;
    if (rejectionReason) text += ` Motivo: ${rejectionReason}.`;
    if (amenityName && reservationStatus === 'PENDING_PAYMENT' && holdExpiresAt) {
      const until = new Intl.DateTimeFormat('es-EC', {
        timeZone,
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(holdExpiresAt);
      text += ` Tu reserva de ${amenityName} sigue apartada hasta ${until}. Envíanos un nuevo comprobante antes de esa hora.`;
    } else if (amenityName && reservationStatus === 'PENDING_PAYMENT') {
      text += ` Envíanos un nuevo comprobante para tu reserva de ${amenityName}.`;
    } else {
      text += ' Escríbenos si necesitas ayuda.';
    }
    return text;
  }

  async handle(job: ProofReviewedJob): Promise<'sent' | 'skipped' | 'failed'> {
    const ctx: TenantContext = {
      tenantId: job.tenantId,
      actorType: 'SYSTEM',
      actorId: 'payment-notifier',
      channel: 'WHATSAPP',
    };
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: job.tenantId },
      select: { whatsappPhoneNumberId: true, timezone: true },
    });
    if (!tenant?.whatsappPhoneNumberId) return 'skipped';

    const data = await this.prisma.withTenant(ctx, async (tx) => {
      const proof = await tx.paymentProof.findFirst({ where: { id: job.proofId, tenantId: job.tenantId } });
      if (!proof) return null;
      const reservation = proof.reservationId
        ? await tx.reservation.findFirst({
            where: { id: proof.reservationId, tenantId: job.tenantId },
            select: {
              status: true,
              holdExpiresAt: true,
              personId: true,
              amenities: { include: { amenity: { select: { name: true } } } },
            },
          })
        : null;
      const personId = reservation?.personId ?? proof.submittedBy ?? null;
      const person = personId
        ? await tx.person.findFirst({
            where: { id: personId, tenantId: job.tenantId, isActive: true },
            select: { waPhone: true },
          })
        : null;
      const receipt =
        job.kind === 'APPROVED'
          ? await tx.collectionReceipt.findFirst({
              where: { tenantId: job.tenantId, paymentProofId: proof.id },
              select: { receiptCode: true },
            })
          : null;
      return { proof, reservation, person, receipt };
    });
    // Staff-registered proofs without a linked resident (e.g. unit-level payments) have nobody to notify.
    if (!data?.person) return 'skipped';

    const text = this.buildMessage({
      job,
      amountCents: data.proof.amountCents,
      amenityName: data.reservation?.amenities.map((a) => a.amenity.name).join(' + ') || null,
      rejectionReason: data.proof.rejectionReason,
      receiptCode: data.receipt?.receiptCode ?? null,
      holdExpiresAt: data.reservation?.holdExpiresAt ?? null,
      reservationStatus: data.reservation?.status ?? null,
      timeZone: tenant.timezone || 'America/Guayaquil',
    });
    const to = data.person.waPhone.replace(/\D/g, '');
    let waMessageId: string | null = null;
    let failure: string | null = null;
    try {
      if (this.policy) {
        // WS5/W3: free text inside the 24h window, approved template (WA_TEMPLATE_PAYMENT_UPDATE) outside it.
        const sent = await this.policy.sendWithWindow(this.sender, {
          tenantId: job.tenantId,
          phoneNumberId: tenant.whatsappPhoneNumberId,
          to,
          body: text,
          template: 'payment_update',
        });
        waMessageId = sent.id;
      } else {
        waMessageId = await this.sender.sendText({ phoneNumberId: tenant.whatsappPhoneNumberId, to, body: text });
      }
    } catch (err) {
      failure = err instanceof Error ? err.name : 'unknown';
    }

    await this.prisma.withTenant(ctx, async (tx) => {
      if (waMessageId) {
        await tx.$executeRaw`INSERT INTO wa_messages
            (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp, processed_at)
          VALUES (${generateUuidV7()}::uuid, ${job.tenantId}::uuid, ${waMessageId}, 'OUTBOUND',
            ${to}, 'text', ${text}, now(), now())
          ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
      }
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: job.tenantId,
          actorType: 'SYSTEM',
          actorId: 'payment-notifier',
          action: failure ? 'PAYMENT_NOTIFY_FAILED' : 'PAYMENT_NOTIFIED',
          entity: 'PaymentProof',
          entityId: job.proofId,
          channel: 'WHATSAPP',
          // Never store the phone number: only the last 4 digits.
          after: { kind: job.kind, waIdSuffix: to.slice(-4), ...(failure ? { error: failure } : {}) },
        },
      });
    });
    if (failure) {
      this.logger.warn(JSON.stringify({ event: 'billing.notify_failed', tenantId: job.tenantId, error: failure }));
      return 'failed';
    }
    return 'sent';
  }
}
