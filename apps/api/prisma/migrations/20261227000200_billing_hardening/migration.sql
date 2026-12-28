-- WS2 finanzas: columnas nuevas, todas nullable o con default (retrocompatible).
ALTER TABLE "payment_proofs"
  ADD COLUMN "submitted_by" TEXT,
  ADD COLUMN "duplicate_of_id" UUID,
  ADD COLUMN "review_flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "payment_anomaly" TEXT;
CREATE INDEX "payment_proofs_tenant_id_amount_cents_transfer_date_idx"
  ON "payment_proofs"("tenant_id", "amount_cents", "transfer_date");

ALTER TABLE "ledger_entries" ADD COLUMN "source" TEXT;

ALTER TABLE "tenant_settings"
  ADD COLUMN "auto_generate_monthly_fees" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "manual_adjustment_max_cents" INTEGER NOT NULL DEFAULT 50000,
  ADD COLUMN "payment_review_sla_minutes" INTEGER NOT NULL DEFAULT 720,
  ADD COLUMN "payment_review_expiry_minutes" INTEGER;
