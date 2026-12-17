-- WhatsApp payment proofs: keep the media reference of inbound images and store the proof file
-- inside the tenant (RLS). PoC storage: the bytes live in the database until a bucket with signed
-- URLs is provisioned (see docs/pending-decisions.md, P-22).
ALTER TABLE "wa_messages" ADD COLUMN "media_id" TEXT, ADD COLUMN "media_mime" TEXT;

CREATE TABLE "payment_proof_files" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "payment_proof_id" UUID NOT NULL,
  "mime_type" TEXT NOT NULL,
  "content" BYTEA NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "payment_proof_files_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_proof_files_payment_proof_id_key" UNIQUE ("payment_proof_id"),
  CONSTRAINT "payment_proof_files_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "payment_proof_files_payment_proof_id_fkey" FOREIGN KEY ("payment_proof_id") REFERENCES "payment_proofs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "payment_proof_files" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_proof_files" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "payment_proof_files"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "payment_proof_files" TO mouvai_app;
