-- WS4 garita (visitas, parqueo, incidencias): todo nullable o con default (retrocompatible).
ALTER TABLE "visits"
  ADD COLUMN "national_id_hash" TEXT,
  ADD COLUMN "cancelled_at" TIMESTAMPTZ,
  ADD COLUMN "cancelled_by" TEXT,
  ADD COLUMN "cancel_reason" TEXT,
  ADD COLUMN "exit_overdue_alerted_at" TIMESTAMPTZ,
  ADD COLUMN "anonymized_at" TIMESTAMPTZ;
CREATE INDEX "visits_tenant_id_national_id_hash_idx" ON "visits"("tenant_id", "national_id_hash");

ALTER TABLE "parking_configs"
  ADD COLUMN "max_billed_hours" INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "stale_exit_hours" INTEGER NOT NULL DEFAULT 12;

ALTER TABLE "tenant_settings"
  ADD COLUMN "visit_early_entry_minutes" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "visit_retention_days" INTEGER NOT NULL DEFAULT 90;

CREATE TABLE "visitor_blacklist" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "national_id_hash" TEXT NOT NULL,
  "national_id_mask" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "visitor_blacklist_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "visitor_blacklist_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "visitor_blacklist_tenant_id_national_id_hash_key" ON "visitor_blacklist"("tenant_id", "national_id_hash");
CREATE INDEX "visitor_blacklist_tenant_id_idx" ON "visitor_blacklist"("tenant_id");

ALTER TABLE "visitor_blacklist" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "visitor_blacklist" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "visitor_blacklist"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "visitor_blacklist" TO mouvai_app;
