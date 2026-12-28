import { DomainError, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { BillingService } from '../billing/billing.service.js';
import { PROOF_READ_ERROR_CODES } from '../billing/payment-proof-checks.js';
import { upfrontCentsFromCharges } from '../billing/reservation-ledger.js';
import type { PaymentProofExtractor } from './payment-proof-extractor.js';
import type { Resident } from './reservation-tools.js';
import {
  checkMediaAcceptable,
  mediaMaxBytes,
  WhatsAppMediaRejectedError,
  type WhatsAppSender,
} from './whatsapp-client.js';

const MEDIA_REJECTION_REPLY: Record<string, string> = {
  MEDIA_TYPE_NOT_ALLOWED: 'Solo puedo leer comprobantes en foto (JPG, PNG o WEBP). Envíame una captura o foto del comprobante.',
  MEDIA_TOO_LARGE: 'La imagen es demasiado pesada. Envíala de nuevo con un tamaño menor a 5 MB.',
};

export interface PaymentProofDeps {
  prisma: PrismaService;
  billing: BillingService;
  extractor: PaymentProofExtractor;
  sender: WhatsAppSender;
}

const usd = (cents: number) => `USD ${(cents / 100).toFixed(2)}`;

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

interface Candidate {
  id: string;
  amenityName: string;
  /** Upfront amount still unpaid (shared calculation with billing: cleaning + rental fee, minus approved proofs). */
  outstandingCents: number;
}

/**
 * A photo from a resident with a reservation awaiting payment becomes a payment proof in review.
 * The model only reads the image; the code creates the proof and staff approves it (constitution IV).
 * Idempotent per inbound message: a retried job does not create a second proof.
 *
 * Candidates are PENDING_PAYMENT reservations and IN_REVIEW ones that still have a balance. With
 * several candidates the proof is matched by outstanding amount, then by an area name in the photo
 * caption; otherwise the resident is asked which one (nothing is registered).
 */
export async function handlePaymentProof(
  deps: PaymentProofDeps,
  resident: Resident,
  input: { waMessageId: string; mediaId: string | null; mediaMime: string | null; caption?: string | null },
): Promise<string> {
  const ctx: TenantContext = {
    tenantId: resident.tenantId,
    actorType: 'PERSON',
    actorId: resident.personId,
    channel: 'WHATSAPP',
  };
  const fileKey = `wa:${input.waMessageId}`;

  const candidates: Candidate[] = await deps.prisma.withTenant(ctx, async (tx) => {
    const reservations = await tx.reservation.findMany({
      where: {
        tenantId: resident.tenantId,
        personId: resident.personId,
        status: { in: ['PENDING_PAYMENT', 'IN_REVIEW'] },
      },
      orderBy: { startsAt: 'asc' },
      include: { amenities: { include: { amenity: { select: { name: true } } } } },
    });
    if (reservations.length === 0) return [];
    const approved = await tx.paymentProof.findMany({
      where: {
        tenantId: resident.tenantId,
        reservationId: { in: reservations.map((r) => r.id) },
        status: 'APPROVED',
      },
      select: { reservationId: true, amountCents: true },
    });
    const paidBy = new Map<string, number>();
    for (const p of approved) {
      if (p.reservationId) paidBy.set(p.reservationId, (paidBy.get(p.reservationId) ?? 0) + p.amountCents);
    }
    return reservations
      .map((r) => ({
        id: r.id,
        amenityName: r.amenities.map((a) => a.amenity.name).join(' + ') || 'tu reserva',
        outstandingCents: Math.max(
          0,
          upfrontCentsFromCharges(r.charges, r.totalCents) - (paidBy.get(r.id) ?? 0),
        ),
      }))
      .filter((c) => c.outstandingCents > 0);
  });
  if (candidates.length === 0) {
    return 'No encontré una reserva pendiente de pago. Si quieres reservar, dime el área, la fecha y la hora.';
  }

  if (!input.mediaId) return 'Envíame el comprobante como foto para registrarlo.';

  const already = await deps.prisma.withTenant(ctx, (tx) =>
    tx.paymentProof.findFirst({
      where: { tenantId: resident.tenantId, fileKey },
      select: { id: true, amountCents: true },
    }),
  );
  if (already) {
    return `Ya recibimos este comprobante de ${usd(already.amountCents)}. Administración lo revisará.`;
  }

  // W5: reject by declared type before spending a download (size is checked by the client on Meta's metadata).
  if (input.mediaMime) {
    try {
      checkMediaAcceptable(input.mediaMime, undefined, mediaMaxBytes());
    } catch (err) {
      if (err instanceof WhatsAppMediaRejectedError) return MEDIA_REJECTION_REPLY[err.code]!;
      throw err;
    }
  }

  let file: { data: Buffer; mimeType: string };
  try {
    file = await deps.sender.downloadMedia(input.mediaId);
  } catch (err) {
    if (err instanceof WhatsAppMediaRejectedError) return MEDIA_REJECTION_REPLY[err.code]!;
    console.warn(JSON.stringify({ event: 'wa.media_download_failed', reason: err instanceof Error ? err.name : 'unknown' }));
    return 'No pude descargar la imagen. Intenta enviarla de nuevo.';
  }

  const extracted = await deps.extractor.extract(file).catch(() => null);
  if (!extracted) {
    return 'No pude leer el comprobante. Envíame una foto donde se vean el banco, el monto, la fecha y la referencia.';
  }

  // F7: pick the reservation this proof pays for.
  let chosen: Candidate | undefined;
  if (candidates.length === 1) {
    chosen = candidates[0];
  } else {
    const byAmount = candidates.filter((c) => c.outstandingCents === extracted.amountCents);
    if (byAmount.length === 1) {
      chosen = byAmount[0];
    } else {
      const caption = norm(input.caption ?? '');
      const pool = byAmount.length > 1 ? byAmount : candidates;
      const byCaption = caption ? pool.filter((c) => caption.includes(norm(c.amenityName))) : [];
      if (byCaption.length === 1) chosen = byCaption[0];
    }
  }
  if (!chosen) {
    const list = candidates.map((c, i) => `${i + 1}) ${c.amenityName}: ${usd(c.outstandingCents)}`).join('\n');
    return (
      `Tienes varias reservas pendientes de pago y el monto del comprobante (${usd(extracted.amountCents)}) no identifica una sola:\n${list}\n` +
      'Envía de nuevo la foto escribiendo en el mensaje el nombre del área a la que corresponde (por ejemplo: "' +
      `${candidates[0]!.amenityName}").`
    );
  }

  let possibleDuplicate = false;
  try {
    // F6: proof and image are stored in one transaction by billing.
    const res = await deps.billing.submitPaymentProof(ctx, {
      unitId: resident.unitId,
      reservationId: chosen.id,
      fileKey,
      bank: extracted.bank,
      amountCents: extracted.amountCents,
      transferDate: extracted.transferDate,
      reference: extracted.reference,
      extractedBy: 'AI',
      file,
      recipientAccount: extracted.recipientAccount ?? null,
      recipientName: extracted.recipientName ?? null,
    });
    possibleDuplicate = res.possibleDuplicate;
  } catch (err) {
    if (err instanceof DomainError) {
      // F5: unreadable/invalid data means another photo, not a failure.
      if (PROOF_READ_ERROR_CODES.has(err.code)) {
        return `No pude tomar los datos del comprobante (${err.message}) Envíame otra foto más clara donde se vean el banco, el monto, la fecha y la referencia.`;
      }
      return `No pude registrar el comprobante: ${err.message}`;
    }
    // The transaction rolled back as a whole (e.g. the image could not be stored): nothing is half-saved.
    console.warn(JSON.stringify({ event: 'wa.proof_failed', reason: err instanceof Error ? err.name : 'unknown' }));
    return `No pude guardar tu comprobante de ${usd(extracted.amountCents)} para ${chosen.amenityName}. Intenta enviarlo de nuevo en unos minutos o contacta a administración.`;
  }

  const mismatch = extracted.amountCents !== chosen.outstandingCents;
  return (
    `Recibimos tu comprobante de ${usd(extracted.amountCents)} para ${chosen.amenityName}. ` +
    (mismatch ? `El monto no coincide con lo que debes pagar (${usd(chosen.outstandingCents)}). ` : '') +
    (possibleDuplicate ? 'Se parece a un comprobante ya registrado; administración lo verificará. ' : '') +
    'Administración lo revisará y te avisaremos.'
  );
}
