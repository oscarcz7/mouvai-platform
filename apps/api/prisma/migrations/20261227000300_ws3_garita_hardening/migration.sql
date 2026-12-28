-- WS3 Garita: TTL/backoff de comandos, idempotencia de eventos, lectores de garita, alerta de gateway.
ALTER TYPE "GatewayCommandStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';

ALTER TABLE "gateway_commands" ADD COLUMN "expires_at" TIMESTAMPTZ;
ALTER TABLE "gateway_commands" ADD COLUMN "next_attempt_at" TIMESTAMPTZ;

ALTER TABLE "access_events" ADD COLUMN "external_event_id" TEXT;
CREATE UNIQUE INDEX "access_events_tenant_id_reader_id_external_event_id_key"
  ON "access_events" ("tenant_id", "reader_id", "external_event_id");
-- Eventos sin lector (readerId NULL) tambien deben ser idempotentes.
CREATE UNIQUE INDEX "access_events_tenant_noreader_external_event_id_key"
  ON "access_events" ("tenant_id", "external_event_id")
  WHERE "reader_id" IS NULL AND "external_event_id" IS NOT NULL;

ALTER TABLE "readers" ADD COLUMN "is_guardhouse" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "tenants" ADD COLUMN "gateway_last_seen_at" TIMESTAMPTZ;
ALTER TABLE "tenants" ADD COLUMN "gateway_alerted_at" TIMESTAMPTZ;
