import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { BillingService } from '../billing/billing.service.js';
import type { PaymentProofExtractor } from './payment-proof-extractor.js';
import type { Resident } from './reservation-tools.js';
import type { WhatsAppSender } from './whatsapp-client.js';

export interface PaymentProofDeps {
  prisma: PrismaService;
  billing: BillingService;
  extractor: PaymentProofExtractor;
  sender: WhatsAppSender;
}

const usd = (cents: number) => `USD ${(cents / 100).toFixed(2)}`;

/**
 * A photo from a resident with a reservation awaiting payment becomes a payment proof in review.
 * The model only reads the image; the code creates the proof and staff approves it (constitution IV).
 * Idempotent per inbound message: a retried job does not create a second proof.
 */
export async function handlePaymentProof(
  deps: PaymentProofDeps,
  resident: Resident,
  input: { waMessageId: string; mediaId: string | null; mediaMime: string | null },
): Promise<string> {
  const ctx: TenantContext = {
    tenantId: resident.tenantId,
    actorType: 'PERSON',
    actorId: resident.personId,
    channel: 'WHATSAPP',
  };
  const fileKey = `wa:${input.waMessageId}`;

  const reservation = await deps.prisma.withTenant(ctx, (tx) =>
    tx.reservation.findFirst({
      where: { tenantId: resident.tenantId, personId: resident.personId, status: 'PENDING_PAYMENT' },
      orderBy: { startsAt: 'asc' },
      include: { amenities: { include: { amenity: { select: { name: true } } } } },
    }),
  );
  if (!reservation) {
    return 'No encontré una reserva pendiente de pago. Si quieres reservar, dime el área, la fecha y la hora.';
  }
  const amenityName = reservation.amenities.map((a) => a.amenity.name).join(' + ') || 'tu reserva';

  if (!input.mediaId) return 'Envíame el comprobante como foto para registrarlo.';

  const already = await deps.prisma.withTenant(ctx, (tx) =>
    tx.paymentProof.findFirst({ where: { tenantId: resident.tenantId, fileKey }, select: { id: true, amountCents: true } }),
  );
  if (already) {
    return `Ya recibimos este comprobante de ${usd(already.amountCents)} para ${amenityName}. Administración lo revisará.`;
  }

  let file: { data: Buffer; mimeType: string };
  try {
    file = await deps.sender.downloadMedia(input.mediaId);
  } catch {
    return 'No pude descargar la imagen. Intenta enviarla de nuevo.';
  }

  const extracted = await deps.extractor.extract(file).catch(() => null);
  if (!extracted) {
    return 'No pude leer el comprobante. Envíame una foto donde se vean el banco, el monto, la fecha y la referencia.';
  }

  let proofId: string;
  try {
    const { proof } = await deps.billing.submitPaymentProof(ctx, {
      unitId: resident.unitId,
      reservationId: reservation.id,
      fileKey,
      bank: extracted.bank,
      amountCents: extracted.amountCents,
      transferDate: extracted.transferDate,
      reference: extracted.reference,
      extractedBy: 'AI',
    });
    proofId = proof.id;
  } catch (err) {
    if (err instanceof DomainError) return `No pude registrar el comprobante: ${err.message}`;
    throw err;
  }

  try {
    await deps.prisma.withTenant(ctx, (tx) =>
      tx.paymentProofFile.create({
        data: {
          id: generateUuidV7(),
          tenantId: resident.tenantId,
          paymentProofId: proofId,
          mimeType: file.mimeType,
          content: file.data,
        },
      }),
    );
  } catch (err) {
    console.warn(JSON.stringify({ event: 'wa.proof_file_failed', reason: err instanceof Error ? err.name : 'unknown' }));
    return `Recibimos tu comprobante de ${usd(extracted.amountCents)} para ${amenityName}, pero no pude guardar la imagen. Administración te contactará.`;
  }

  const mismatch = extracted.amountCents !== reservation.totalCents;
  return (
    `Recibimos tu comprobante de ${usd(extracted.amountCents)} para ${amenityName}. ` +
    (mismatch ? `El monto no coincide con lo que debes pagar (${usd(reservation.totalCents)}). ` : '') +
    'Administración lo revisará y te avisaremos.'
  );
}
