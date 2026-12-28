-- WS5 WhatsApp: fiabilidad y seguridad. Todo nullable o con default (retrocompatible).

-- W2: claim "processing" antes de enviar a Meta. W10: estado de entrega reportado por Meta.
ALTER TABLE "wa_messages"
  ADD COLUMN "processing_at" TIMESTAMPTZ,
  ADD COLUMN "delivery_status" TEXT,
  ADD COLUMN "delivery_status_at" TIMESTAMPTZ,
  ADD COLUMN "delivery_error_code" INTEGER,
  ADD COLUMN "delivery_error" TEXT;
CREATE INDEX "wa_messages_tenant_id_delivery_status_idx" ON "wa_messages"("tenant_id", "delivery_status");

-- W4 / W6: parámetros por edificio.
ALTER TABLE "tenant_settings"
  ADD COLUMN "wa_handoff_minutes" INTEGER NOT NULL DEFAULT 120,
  ADD COLUMN "wa_rate_limit_per_minute" INTEGER NOT NULL DEFAULT 8,
  ADD COLUMN "wa_daily_token_cap" INTEGER NOT NULL DEFAULT 60000;

-- W4: consumo diario de tokens por residente (wa_id), sin PII adicional.
CREATE TABLE "wa_usage_daily" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "wa_id" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "input_tokens" INTEGER NOT NULL DEFAULT 0,
  "output_tokens" INTEGER NOT NULL DEFAULT 0,
  "llm_calls" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "wa_usage_daily_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wa_usage_daily_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "wa_usage_daily_tenant_id_wa_id_day_key" ON "wa_usage_daily"("tenant_id", "wa_id", "day");
CREATE INDEX "wa_usage_daily_tenant_id_idx" ON "wa_usage_daily"("tenant_id");

ALTER TABLE "wa_usage_daily" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wa_usage_daily" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "wa_usage_daily"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "wa_usage_daily" TO mouvai_app;
