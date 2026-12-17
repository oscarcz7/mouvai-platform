import { Inject, Injectable, Optional } from '@nestjs/common';
import { DomainError, generateUuidV7, type TenantContext } from '@mouvai/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { type BuildingConfigImportJson, TenantsService } from '../tenants/tenants.service.js';
import { createConfigExtractor, type ConfigExtractor } from './config-extractor.js';
import type { ExtractDraftDto, UpdateDraftDto } from './dto/onboarding.dto.js';

export const CONFIG_EXTRACTOR = Symbol('CONFIG_EXTRACTOR');

@Injectable()
export class OnboardingService {
  private readonly extractor: ConfigExtractor;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TenantsService) private readonly tenantsService: TenantsService,
    @Optional() @Inject(CONFIG_EXTRACTOR) extractor?: ConfigExtractor,
  ) {
    this.extractor = extractor ?? createConfigExtractor();
  }

  async extractDraft(ctx: TenantContext, input: ExtractDraftDto) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { id: true, code: true, name: true, timezone: true },
    });
    if (!tenant) {
      throw new DomainError('TENANT_NOT_FOUND', 'Edificio no encontrado.', 404);
    }

    const docs = await this.prisma.withTenant(ctx, (tx) =>
      tx.tenantDocument.findMany({
        where: {
          tenantId: ctx.tenantId,
          status: 'READY',
          ...(input.documentIds && input.documentIds.length > 0
            ? { id: { in: input.documentIds } }
            : {}),
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, title: true, extractedText: true },
      }),
    );

    const combinedText = [
      ...docs
        .filter((d) => Boolean(d.extractedText?.trim()))
        .map((d) => `# ${d.title}\n\n${d.extractedText}`),
      ...(input.rawText?.trim() ? [input.rawText.trim()] : []),
    ].join('\n\n---\n\n');

    if (!combinedText.trim()) {
      throw new DomainError(
        'NO_DOCUMENT_TEXT',
        'No hay texto disponible en los documentos del edificio. Sube primero un manual o reglamento.',
        422,
      );
    }

    const extracted = await this.extractor.extract({
      tenantCode: tenant.code,
      tenantName: tenant.name,
      timezone: tenant.timezone,
      documentText: combinedText,
    });

    return this.prisma.withTenant(ctx, async (tx) => {
      const draft = await tx.onboardingDraft.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          sourceDocumentIds: docs.map((d) => d.id),
          status: 'READY_FOR_REVIEW',
          extractedConfig: extracted.extractedConfig as unknown as Prisma.InputJsonValue,
          missingDecisions: extracted.missingDecisions as unknown as Prisma.InputJsonValue,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'ONBOARDING_DRAFT_CREATED',
          entity: 'OnboardingDraft',
          entityId: draft.id,
          channel: ctx.channel,
          after: {
            source: extracted.source,
            documentCount: docs.length,
            missingCount: extracted.missingDecisions.length,
          },
        },
      });

      return { ...draft, extractorSource: extracted.source };
    });
  }

  async listDrafts(ctx: TenantContext) {
    return this.prisma.withTenant(ctx, (tx) =>
      tx.onboardingDraft.findMany({
        where: { tenantId: ctx.tenantId },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    );
  }

  async getDraft(ctx: TenantContext, draftId: string) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const draft = await tx.onboardingDraft.findFirst({
        where: { id: draftId, tenantId: ctx.tenantId },
      });
      if (!draft) {
        throw new DomainError('DRAFT_NOT_FOUND', 'Borrador de onboarding no encontrado.', 404);
      }
      return draft;
    });
  }

  async updateDraft(ctx: TenantContext, draftId: string, input: UpdateDraftDto) {
    return this.prisma.withTenant(ctx, async (tx) => {
      const existing = await tx.onboardingDraft.findFirst({
        where: { id: draftId, tenantId: ctx.tenantId },
      });
      if (!existing) {
        throw new DomainError('DRAFT_NOT_FOUND', 'Borrador de onboarding no encontrado.', 404);
      }
      if (existing.status === 'APPLIED') {
        throw new DomainError(
          'DRAFT_ALREADY_APPLIED',
          'Este borrador ya fue aplicado; genera un nuevo borrador si deseas volver a extraer.',
          422,
        );
      }
      const updated = await tx.onboardingDraft.update({
        where: { id: existing.id },
        data: {
          ...(input.extractedConfig !== undefined
            ? { extractedConfig: input.extractedConfig as Prisma.InputJsonValue }
            : {}),
          ...(input.missingDecisions !== undefined
            ? { missingDecisions: input.missingDecisions as Prisma.InputJsonValue }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          reviewedBy: ctx.actorId,
        },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'ONBOARDING_DRAFT_UPDATED',
          entity: 'OnboardingDraft',
          entityId: existing.id,
          channel: ctx.channel,
          after: { status: updated.status },
        },
      });
      return updated;
    });
  }

  /**
   * Applies a human-reviewed draft transactionally to the active tenant via TenantsService.importConfig.
   * Never trusts the draft's tenant.code to prevent cross-tenant writes (Constitution I).
   */
  async applyDraft(ctx: TenantContext, draftId: string) {
    const [tenant, draft] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: ctx.tenantId },
        select: { id: true, code: true, name: true, timezone: true },
      }),
      this.getDraft(ctx, draftId),
    ]);
    if (!tenant) {
      throw new DomainError('TENANT_NOT_FOUND', 'Edificio no encontrado.', 404);
    }
    if (draft.status === 'APPLIED') {
      throw new DomainError('DRAFT_ALREADY_APPLIED', 'Este borrador ya fue aplicado.', 422);
    }
    if (draft.status === 'DISCARDED') {
      throw new DomainError('DRAFT_DISCARDED', 'Este borrador fue descartado.', 422);
    }

    const rawConfig = draft.extractedConfig as unknown as BuildingConfigImportJson;
    if (!rawConfig || !rawConfig.settings || !Array.isArray(rawConfig.amenities)) {
      throw new DomainError(
        'INVALID_DRAFT_CONFIG',
        'El borrador no tiene una estructura válida de configuración.',
        422,
      );
    }

    const scopedConfig: BuildingConfigImportJson = {
      ...rawConfig,
      tenant: {
        ...rawConfig.tenant,
        code: tenant.code,
        name: rawConfig.tenant?.name?.trim() || tenant.name,
        timezone: rawConfig.tenant?.timezone || tenant.timezone,
        // Never wipe existing bankAccounts / contacts / officeHours if omitted or empty in an AI draft.
        ...(Array.isArray(rawConfig.tenant?.bankAccounts) && rawConfig.tenant.bankAccounts.length > 0
          ? { bankAccounts: rawConfig.tenant.bankAccounts }
          : { bankAccounts: undefined }),
        ...(rawConfig.tenant?.administrator ? { administrator: rawConfig.tenant.administrator } : { administrator: undefined }),
        ...(rawConfig.tenant?.security ? { security: rawConfig.tenant.security } : { security: undefined }),
        ...(rawConfig.tenant?.officeHours ? { officeHours: rawConfig.tenant.officeHours } : { officeHours: undefined }),
      },
      unitTypes: Array.isArray(rawConfig.unitTypes) ? rawConfig.unitTypes : [],
      cleaningCombos: Array.isArray(rawConfig.cleaningCombos) ? rawConfig.cleaningCombos : [],
      parking: rawConfig.parking ?? {
        spots: 0,
        freeMinutes: 180,
        overtimeFeeCentsPerHour: 0,
        rounding: 'CEIL_HOUR',
        alertMarginMinutes: 15,
      },
    };

    const applied = await this.tenantsService.importConfig(scopedConfig, ctx.actorId);

    const updatedDraft = await this.prisma.withTenant(ctx, async (tx) => {
      const saved = await tx.onboardingDraft.update({
        where: { id: draft.id },
        data: {
          status: 'APPLIED',
          reviewedBy: ctx.actorId,
          appliedAt: new Date(),
        },
      });
      await tx.auditLog.create({
        data: {
          id: generateUuidV7(),
          tenantId: ctx.tenantId,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: 'ONBOARDING_DRAFT_APPLIED',
          entity: 'OnboardingDraft',
          entityId: draft.id,
          channel: ctx.channel,
          after: { tenantId: applied.tenantId, amenitiesCount: scopedConfig.amenities.length },
        },
      });
      return saved;
    });

    return { draft: updatedDraft, applied };
  }
}
