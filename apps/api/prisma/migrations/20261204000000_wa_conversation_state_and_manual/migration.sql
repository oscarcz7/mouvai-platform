-- Persistent WhatsApp conversation state, interactive reply ids, and zero-cost Spanish FTS manual chunks.

ALTER TABLE "wa_messages" ADD COLUMN "interactive_id" TEXT;

CREATE TABLE "wa_conversation_states" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "wa_id" TEXT NOT NULL,
  "pending_action" JSONB,
  "pending_expires_at" TIMESTAMPTZ,
  "handoff_until" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "wa_conversation_states_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wa_conversation_states_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "wa_conversation_states_tenant_id_wa_id_key" ON "wa_conversation_states"("tenant_id", "wa_id");
CREATE INDEX "wa_conversation_states_tenant_id_idx" ON "wa_conversation_states"("tenant_id");

ALTER TABLE "wa_conversation_states" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wa_conversation_states" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "wa_conversation_states"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "wa_conversation_states" TO mouvai_app;

-- Building manual & bylaws chunks with generated Spanish tsvector for zero-cost RAG.
CREATE TABLE "tenant_manual_chunks" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_name" TEXT NOT NULL,
  "section_title" TEXT NOT NULL,
  "chunk_index" INTEGER NOT NULL,
  "content" TEXT NOT NULL,
  "tsv" tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('spanish', coalesce("section_title", '')), 'A') ||
    setweight(to_tsvector('spanish', coalesce("content", '')), 'B')
  ) STORED,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "tenant_manual_chunks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tenant_manual_chunks_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "tenant_manual_chunks_tenant_id_doc_idx_key" ON "tenant_manual_chunks"("tenant_id", "document_name", "chunk_index");
CREATE INDEX "tenant_manual_chunks_tenant_id_idx" ON "tenant_manual_chunks"("tenant_id");
CREATE INDEX "tenant_manual_chunks_tsv_idx" ON "tenant_manual_chunks" USING GIN ("tsv");

ALTER TABLE "tenant_manual_chunks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_manual_chunks" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "tenant_manual_chunks"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_manual_chunks" TO mouvai_app;
