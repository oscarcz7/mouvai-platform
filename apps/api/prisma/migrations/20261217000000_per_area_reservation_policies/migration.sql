-- Spec 006b: Per-area reservation policies, approval workflow, generic billing types, and tenant holidays (RLS)

ALTER TYPE "ReservationStatus" ADD VALUE IF NOT EXISTS 'PENDING_APPROVAL';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'RENTAL_FEE';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'CANCELLATION_FEE';

ALTER TABLE "tenant_settings"
  ADD COLUMN "default_reservation_policy" JSONB,
  ADD COLUMN "demote_owner_with_long_term_tenant" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "amenities"
  ADD COLUMN "reservation_policy" JSONB,
  ADD COLUMN "mutually_exclusive_amenity_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];

ALTER TABLE "cleaning_combos"
  ADD COLUMN "capacity_override" INTEGER;

ALTER TABLE "reservations"
  ADD COLUMN "change_count" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "tenant_holidays" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "date" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "closed" BOOLEAN NOT NULL DEFAULT true,
  "custom_hours" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "tenant_holidays_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tenant_holidays_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "tenant_holidays_tenant_id_date_key" ON "tenant_holidays"("tenant_id", "date");
CREATE INDEX "tenant_holidays_tenant_id_idx" ON "tenant_holidays"("tenant_id");

ALTER TABLE "tenant_holidays" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_holidays" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "tenant_holidays"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_holidays" TO mouvai_app;
