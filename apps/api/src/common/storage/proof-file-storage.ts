import { type Prisma } from '@prisma/client';

/**
 * WS7/O7: interfaz de almacenamiento de imágenes de comprobantes. Hoy la implementación guarda los bytes
 * en la BD (tabla payment_proof_files, aislada por RLS y dentro de la misma transacción que el comprobante).
 * Mañana puede haber una implementación contra Vercel Blob o un bucket S3 compatible: solo hay que
 * implementar esta interfaz y registrar el driver con PROOF_STORAGE_DRIVER; el servicio de facturación no cambia.
 */
export interface ProofFileStorage {
  put(tx: Prisma.TransactionClient, file: ProofFileInput): Promise<void>;
  get(tx: Prisma.TransactionClient, tenantId: string, proofId: string): Promise<StoredProofFile | null>;
  /** Tipos MIME de los comprobantes que tienen archivo (para listados, sin traer los bytes). */
  mimeTypes(tx: Prisma.TransactionClient, tenantId: string, proofIds: string[]): Promise<Map<string, string>>;
}

export interface ProofFileInput {
  readonly id: string;
  readonly tenantId: string;
  readonly proofId: string;
  readonly mimeType: string;
  readonly content: Buffer;
}

export interface StoredProofFile {
  readonly mimeType: string;
  readonly content: Buffer;
}

export class DbProofFileStorage implements ProofFileStorage {
  async put(tx: Prisma.TransactionClient, file: ProofFileInput): Promise<void> {
    await tx.paymentProofFile.create({
      data: {
        id: file.id,
        tenantId: file.tenantId,
        paymentProofId: file.proofId,
        mimeType: file.mimeType,
        content: file.content,
      },
    });
  }

  async get(tx: Prisma.TransactionClient, tenantId: string, proofId: string): Promise<StoredProofFile | null> {
    const file = await tx.paymentProofFile.findFirst({
      where: { tenantId, paymentProofId: proofId },
      select: { mimeType: true, content: true },
    });
    return file ? { mimeType: file.mimeType, content: Buffer.from(file.content) } : null;
  }

  async mimeTypes(tx: Prisma.TransactionClient, tenantId: string, proofIds: string[]): Promise<Map<string, string>> {
    if (proofIds.length === 0) return new Map();
    const files = await tx.paymentProofFile.findMany({
      where: { tenantId, paymentProofId: { in: proofIds } },
      select: { paymentProofId: true, mimeType: true },
    });
    return new Map(files.map((f) => [f.paymentProofId, f.mimeType]));
  }
}

/** Selección del driver. Solo `db` existe hoy; un valor desconocido falla en el arranque en vez de degradar. */
export function createProofFileStorage(driver: string | undefined = process.env['PROOF_STORAGE_DRIVER']): ProofFileStorage {
  const name = (driver ?? 'db').toLowerCase();
  if (name === 'db') return new DbProofFileStorage();
  throw new Error(`PROOF_STORAGE_DRIVER desconocido: ${name}. Valores soportados: db.`);
}
