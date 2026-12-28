import { Inject, Injectable } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { invalidateTenantConversationContext } from '../messaging/conversation-context.service.js';
import { chunkManualText } from '../messaging/manual-search.service.js';
import {
  signDocumentDownloadToken,
  verifyDocumentDownloadToken,
} from './document-download-token.js';
import { assertDocumentFile } from '../../common/security/upload-validation.js';
import { extractDocumentText } from './document-text.extractor.js';
import type {
  DocumentCategoryValue,
  ReplaceDocumentDto,
  UpdateDocumentDto,
  UploadDocumentDto,
} from './dto/documents.dto.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_EXTS = ['.pdf', '.docx', '.md', '.txt', '.csv', '.json'];

function assertSupportedFile(fileName: string, bytes: Buffer): void {
  if (bytes.length === 0) {
    throw new DomainError('EMPTY_DOCUMENT', 'El archivo está vacío.', 422);
  }
  if (bytes.length > MAX_FILE_BYTES) {
    throw new DomainError('DOCUMENT_TOO_LARGE', 'El archivo supera el límite máximo de 10 MB.', 422);
  }
  const lower = fileName.toLowerCase();
  if (!ALLOWED_EXTS.some((ext) => lower.endsWith(ext))) {
    throw new DomainError(
      'UNSUPPORTED_DOCUMENT_TYPE',
      'Formato no soportado. Usa PDF, DOCX, Markdown (.md), texto (.txt) o CSV.',
      422,
    );
  }
}

@Injectable()
export class DocumentsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async indexDocumentChunksInTx(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      documentId: string;
      documentName: string;
      text: string;
      enabledForBot: boolean;
    },
  ): Promise<number> {
    await tx.tenantManualChunk.deleteMany({
      where: {
        tenantId: params.tenantId,
        OR: [{ documentId: params.documentId }, { documentName: params.documentName }],
      },
    });
    if (!params.enabledForBot || !params.text.trim()) return 0;
    const chunks = chunkManualText(params.text);
    if (chunks.length === 0) return 0;
    await tx.tenantManualChunk.createMany({
      data: chunks.map((c, idx) => ({
        id: generateUuidV7(),
        tenantId: params.tenantId,
        documentId: params.documentId,
        documentName: params.documentName,
        sectionTitle: c.sectionTitle,
        chunkIndex: idx,
        content: c.content,
      })),
    });
    return chunks.length;
  }

  async list(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.tenantDocument.findMany({
        where: { tenantId: ctx.tenantId },
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          title: true,
          category: true,
          fileName: true,
          mimeType: true,
          sizeBytes: true,
          version: true,
          status: true,
          errorMessage: true,
          enabledForBot: true,
          chunkCount: true,
          uploadedBy: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
  }

  async upload(ctx: TenantContext, input: UploadDocumentDto) {
    const bytes = Buffer.from(input.contentBase64, 'base64');
    assertSupportedFile(input.fileName, bytes);
    const canonicalMime = assertDocumentFile(input.fileName, input.mimeType, bytes);

    const extractedText =
      input.textOverride?.trim() ||
      (await extractDocumentText({
        fileName: input.fileName,
        mimeType: canonicalMime,
        bytes,
      }));
    const enabledForBot = input.enabledForBot ?? true;
    const docId = generateUuidV7();
    const title = input.title.trim();
    const category: DocumentCategoryValue = input.category ?? 'MANUAL';
    const hasText = extractedText.length > 0;

    return this.prisma.withTenant(ctx, async (tx) => {
      const created = await tx.tenantDocument.create({
        data: {
          id: docId,
          tenantId: ctx.tenantId,
          title,
          category,
          fileName: input.fileName.trim(),
          mimeType: canonicalMime,
          sizeBytes: bytes.length,
          contentBytes: bytes,
          extractedText: extractedText || null,
          version: 1,
          status: hasText ? 'READY' : 'FAILED',
          errorMessage: hasText
            ? null
            : 'No se pudo extraer texto legible del archivo. Puedes reemplazarlo o pegar su texto.',
          enabledForBot,
          chunkCount: 0,
          uploadedBy: ctx.actorId,
        },
      });

      const chunkCount = await this.indexDocumentChunksInTx(tx, {
        tenantId: ctx.tenantId,
        documentId: created.id,
        documentName: created.title,
        text: extractedText,
        enabledForBot,
      });

      const finalDoc = await tx.tenantDocument.update({
        where: { id: created.id },
        data: { chunkCount },
        select: {
          id: true,
          title: true,
          category: true,
          fileName: true,
          mimeType: true,
          sizeBytes: true,
          version: true,
          status: true,
          errorMessage: true,
          enabledForBot: true,
          chunkCount: true,
          uploadedBy: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'DOCUMENT_UPLOADED',
          entity: 'TenantDocument',
          entityId: finalDoc.id,
          channel: ctx.channel,
          after: { title: finalDoc.title, fileName: finalDoc.fileName, chunkCount, enabledForBot },
        },
      });

      invalidateTenantConversationContext(ctx.tenantId);
      return finalDoc;
    });
  }

  async replace(ctx: TenantContext, documentId: string, input: ReplaceDocumentDto) {
    const bytes = Buffer.from(input.contentBase64, 'base64');
    assertSupportedFile(input.fileName, bytes);
    const canonicalMime = assertDocumentFile(input.fileName, input.mimeType, bytes);

    const extractedText =
      input.textOverride?.trim() ||
      (await extractDocumentText({
        fileName: input.fileName,
        mimeType: canonicalMime,
        bytes,
      }));
    const hasText = extractedText.length > 0;

    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.tenantDocument.findFirst({
        where: { id: documentId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 'Documento no encontrado.', 404);
      }

      const chunkCount = await this.indexDocumentChunksInTx(tx, {
        tenantId: ctx.tenantId,
        documentId: existing.id,
        documentName: existing.title,
        text: extractedText,
        enabledForBot: existing.enabledForBot,
      });

      const updated = await tx.tenantDocument.update({
        where: { id: existing.id },
        data: {
          fileName: input.fileName.trim(),
          mimeType: canonicalMime,
          sizeBytes: bytes.length,
          contentBytes: bytes,
          extractedText: extractedText || null,
          version: { increment: 1 },
          status: hasText ? 'READY' : 'FAILED',
          errorMessage: hasText ? null : 'No se pudo extraer texto legible del archivo.',
          chunkCount,
          uploadedBy: ctx.actorId,
        },
        select: {
          id: true,
          title: true,
          category: true,
          fileName: true,
          mimeType: true,
          sizeBytes: true,
          version: true,
          status: true,
          errorMessage: true,
          enabledForBot: true,
          chunkCount: true,
          uploadedBy: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'DOCUMENT_REPLACED',
          entity: 'TenantDocument',
          entityId: updated.id,
          channel: ctx.channel,
          before: { fileName: existing.fileName, version: existing.version },
          after: { fileName: updated.fileName, version: updated.version, chunkCount },
        },
      });

      invalidateTenantConversationContext(ctx.tenantId);
      return updated;
    });
  }

  async update(ctx: TenantContext, documentId: string, input: UpdateDocumentDto) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.tenantDocument.findFirst({
        where: { id: documentId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 'Documento no encontrado.', 404);
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
      const nextEnabled =
        input.enabledForBot !== undefined ? input.enabledForBot : existing.enabledForBot;
      const shouldReindex =
        nextEnabled !== existing.enabledForBot || nextTitle !== existing.title;

      let chunkCount = existing.chunkCount;
      if (shouldReindex) {
        chunkCount = await this.indexDocumentChunksInTx(tx, {
          tenantId: ctx.tenantId,
          documentId: existing.id,
          documentName: nextTitle,
          text: existing.extractedText ?? '',
          enabledForBot: nextEnabled,
        });
      }

      const updated = await tx.tenantDocument.update({
        where: { id: existing.id },
        data: {
          title: nextTitle,
          ...(input.category !== undefined ? { category: input.category } : {}),
          enabledForBot: nextEnabled,
          chunkCount,
        },
        select: {
          id: true,
          title: true,
          category: true,
          fileName: true,
          mimeType: true,
          sizeBytes: true,
          version: true,
          status: true,
          errorMessage: true,
          enabledForBot: true,
          chunkCount: true,
          uploadedBy: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'DOCUMENT_UPDATED',
          entity: 'TenantDocument',
          entityId: updated.id,
          channel: ctx.channel,
          before: { title: existing.title, enabledForBot: existing.enabledForBot },
          after: { title: updated.title, enabledForBot: updated.enabledForBot, chunkCount },
        },
      });

      invalidateTenantConversationContext(ctx.tenantId);
      return updated;
    });
  }

  async createDownloadUrl(ctx: TenantContext, documentId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const doc = await tx.tenantDocument.findFirst({
        where: { id: documentId, tenantId: ctx.tenantId },
        select: { id: true, fileName: true },
      });
      if (!doc) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 'Documento no encontrado.', 404);
      }
      const signed = signDocumentDownloadToken(ctx.tenantId, doc.id);
      return {
        url: `/documents/download/${signed.token}`,
        fileName: doc.fileName,
        expiresAt: signed.expiresAt,
      };
    });
  }

  async downloadByToken(token: string) {
    const payload = verifyDocumentDownloadToken(token);
    if (!payload) {
      throw new DomainError('INVALID_DOWNLOAD_TOKEN', 'El enlace de descarga es inválido o expiró.', 401);
    }
    const ctx: TenantContext = {
      tenantId: payload.tenantId,
      actorType: 'SYSTEM',
      actorId: 'signed-download',
      channel: 'DASHBOARD',
    };
    return this.prisma.withTenant(ctx, async (tx) => {
      const doc = await tx.tenantDocument.findFirst({
        where: { id: payload.documentId, tenantId: payload.tenantId },
        select: { fileName: true, mimeType: true, contentBytes: true },
      });
      if (!doc || !doc.contentBytes) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 'Documento no disponible.', 404);
      }
      return {
        fileName: doc.fileName,
        mimeType: doc.mimeType,
        bytes: Buffer.from(doc.contentBytes),
      };
    });
  }

  async delete(ctx: TenantContext, documentId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.tenantDocument.findFirst({
        where: { id: documentId, tenantId: ctx.tenantId },
        select: { id: true, title: true, fileName: true },
      });
      if (!existing) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 'Documento no encontrado.', 404);
      }
      await tx.tenantManualChunk.deleteMany({
        where: { tenantId: ctx.tenantId, documentId: existing.id },
      });
      await tx.tenantDocument.delete({ where: { id: existing.id } });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'DOCUMENT_DELETED',
          entity: 'TenantDocument',
          entityId: existing.id,
          channel: ctx.channel,
          before: existing,
        },
      });
      invalidateTenantConversationContext(ctx.tenantId);
      return { deleted: true };
    });
  }
}
