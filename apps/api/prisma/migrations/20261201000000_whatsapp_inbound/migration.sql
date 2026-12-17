-- WhatsApp Cloud API inbound channel (docs/integrations/whatsapp.md).
-- One WhatsApp phone number per building: the webhook resolves the tenant from it.
ALTER TABLE "tenants" ADD COLUMN "whatsapp_phone_number_id" TEXT;
CREATE UNIQUE INDEX "tenants_whatsapp_phone_number_id_key" ON "tenants"("whatsapp_phone_number_id");

-- Inbound messages, stored once per Meta message id (idempotent webhook delivery).
-- Body text is personal data: retention is 90 days (docs/integrations/whatsapp.md).
CREATE TABLE "wa_messages" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "wa_message_id" TEXT NOT NULL,
  "direction" TEXT NOT NULL DEFAULT 'INBOUND',
  "from_wa_id" TEXT NOT NULL,
  "message_type" TEXT NOT NULL,
  "body_text" TEXT,
  "message_timestamp" TIMESTAMPTZ NOT NULL,
  "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processed_at" TIMESTAMPTZ,

  CONSTRAINT "wa_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wa_messages_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "wa_messages_tenant_id_wa_message_id_key" ON "wa_messages"("tenant_id", "wa_message_id");
CREATE INDEX "wa_messages_tenant_id_from_wa_id_received_at_idx" ON "wa_messages"("tenant_id", "from_wa_id", "received_at");

ALTER TABLE "wa_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wa_messages" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "wa_messages"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Privileges for the application role (same as the other tables; created by migrations run as mouvai_owner).
GRANT SELECT, INSERT, UPDATE, DELETE ON "wa_messages" TO mouvai_app;
