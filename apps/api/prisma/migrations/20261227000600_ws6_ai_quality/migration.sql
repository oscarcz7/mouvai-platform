-- WS6 Calidad de IA. Retrocompatible: tabla nueva con RLS + extensión opcional.

-- A2: búsqueda por trigramas como respaldo del RAG del manual (errores de tipeo). Si el rol no puede crear la
-- extensión (p. ej. Neon sin permisos), la búsqueda omite esa etapa y responde "no sé".
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm no disponible: %', SQLERRM;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS "tenant_manual_chunks_content_trgm_idx"
      ON "tenant_manual_chunks" USING GIN ("content" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "tenant_manual_chunks_title_trgm_idx"
      ON "tenant_manual_chunks" USING GIN ("section_title" gin_trgm_ops);
  END IF;
END $$;

-- A4: métricas agregadas por edificio, día y modelo (sin PII, sin texto de mensajes).
CREATE TABLE "wa_ai_metrics_daily" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "day" DATE NOT NULL,
  "model" TEXT NOT NULL,
  "turns" INTEGER NOT NULL DEFAULT 0,
  "llm_calls" INTEGER NOT NULL DEFAULT 0,
  "input_tokens" BIGINT NOT NULL DEFAULT 0,
  "output_tokens" BIGINT NOT NULL DEFAULT 0,
  "cost_micros" BIGINT NOT NULL DEFAULT 0,
  "latency_ms_total" BIGINT NOT NULL DEFAULT 0,
  "latency_ms_max" INTEGER NOT NULL DEFAULT 0,
  "tool_calls" INTEGER NOT NULL DEFAULT 0,
  "tool_errors" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "wa_ai_metrics_daily_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wa_ai_metrics_daily_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "wa_ai_metrics_daily_tenant_id_day_model_key" ON "wa_ai_metrics_daily"("tenant_id", "day", "model");
CREATE INDEX "wa_ai_metrics_daily_tenant_id_idx" ON "wa_ai_metrics_daily"("tenant_id");

ALTER TABLE "wa_ai_metrics_daily" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wa_ai_metrics_daily" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "wa_ai_metrics_daily"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "wa_ai_metrics_daily" TO mouvai_app;
