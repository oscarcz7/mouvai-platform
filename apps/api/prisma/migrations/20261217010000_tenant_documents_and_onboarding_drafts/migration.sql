-- Spec 013: Tenant document repository, AI onboarding drafts, and optional bot instructions (RLS)

CREATE TYPE "DocumentCategory" AS ENUM ('MANUAL', 'BYLAWS', 'TARIFF', 'CIRCULAR', 'OTHER');
CREATE TYPE "DocumentStatus" AS ENUM ('PROCESSING', 'READY', 'FAILED');
CREATE TYPE "OnboardingDraftStatus" AS ENUM ('EXTRACTING', 'READY_FOR_REVIEW', 'APPLIED', 'DISCARDED', 'FAILED');

ALTER TABLE "tenant_settings"
  ADD COLUMN "bot_instructions" TEXT;

CREATE TABLE "tenant_documents" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "category" "DocumentCategory" NOT NULL DEFAULT 'MANUAL',
  "file_name" TEXT NOT NULL,
  "mime_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "content_bytes" BYTEA,
  "extracted_text" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" "DocumentStatus" NOT NULL DEFAULT 'READY',
  "error_message" TEXT,
  "enabled_for_bot" BOOLEAN NOT NULL DEFAULT true,
  "chunk_count" INTEGER NOT NULL DEFAULT 0,
  "uploaded_by" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "tenant_documents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tenant_documents_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "tenant_documents_tenant_id_idx" ON "tenant_documents"("tenant_id");

ALTER TABLE "tenant_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "tenant_documents"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_documents" TO mouvai_app;

ALTER TABLE "tenant_manual_chunks"
  ADD COLUMN "document_id" UUID,
  ADD CONSTRAINT "tenant_manual_chunks_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "tenant_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "tenant_manual_chunks_tenant_id_document_id_idx"
  ON "tenant_manual_chunks"("tenant_id", "document_id");

CREATE TABLE "onboarding_drafts" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "source_document_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "status" "OnboardingDraftStatus" NOT NULL DEFAULT 'READY_FOR_REVIEW',
  "extracted_config" JSONB NOT NULL,
  "missing_decisions" JSONB NOT NULL,
  "error_message" TEXT,
  "reviewed_by" TEXT,
  "applied_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "onboarding_drafts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "onboarding_drafts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "onboarding_drafts_tenant_id_idx" ON "onboarding_drafts"("tenant_id");

ALTER TABLE "onboarding_drafts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "onboarding_drafts" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "onboarding_drafts"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "onboarding_drafts" TO mouvai_app;
