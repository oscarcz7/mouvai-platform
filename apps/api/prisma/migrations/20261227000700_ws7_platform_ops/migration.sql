-- WS7 Plataforma y operación. Todo aditivo y retrocompatible (nada se borra ni se renombra).

-- O5: restricción anti doble reserva a nivel de BD (defensa en profundidad sobre los advisory locks).
-- Se mantiene una tabla auxiliar con un rango por (reservación, área EXCLUSIVE) para reservaciones activas
-- de residentes. SHARED (capacidad) y ADMIN_BLOCK no entran: sus reglas siguen en el motor de reglas.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE "reservation_amenity_slots" (
  "reservation_id" UUID NOT NULL,
  "amenity_id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "during" TSTZRANGE NOT NULL,

  CONSTRAINT "reservation_amenity_slots_pkey" PRIMARY KEY ("reservation_id", "amenity_id"),
  CONSTRAINT "reservation_amenity_slots_reservation_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "reservation_amenity_slots_amenity_fkey" FOREIGN KEY ("amenity_id") REFERENCES "amenities"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "reservation_amenity_slots_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "reservation_amenity_slots_no_overlap"
    EXCLUDE USING gist ("tenant_id" WITH =, "amenity_id" WITH =, "during" WITH &&)
);
CREATE INDEX "reservation_amenity_slots_tenant_id_idx" ON "reservation_amenity_slots"("tenant_id");

ALTER TABLE "reservation_amenity_slots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reservation_amenity_slots" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "reservation_amenity_slots"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "reservation_amenity_slots" TO mouvai_app;

CREATE OR REPLACE FUNCTION sync_reservation_slots(p_reservation_id UUID) RETURNS VOID AS $$
BEGIN
  DELETE FROM reservation_amenity_slots WHERE reservation_id = p_reservation_id;
  INSERT INTO reservation_amenity_slots (reservation_id, amenity_id, tenant_id, during)
  SELECT r.id, ra.amenity_id, r.tenant_id, tstzrange(r.starts_at, r.ends_at, '[)')
  FROM reservations r
  JOIN reservation_amenities ra ON ra.reservation_id = r.id
  JOIN amenities a ON a.id = ra.amenity_id
  WHERE r.id = p_reservation_id
    AND r.status IN ('PENDING_APPROVAL', 'PENDING_PAYMENT', 'IN_REVIEW', 'CONFIRMED')
    AND a.mode = 'EXCLUSIVE'
    AND r.ends_at > r.starts_at;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION trg_reservations_sync_slots() RETURNS TRIGGER AS $$
BEGIN
  PERFORM sync_reservation_slots(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION trg_reservation_amenities_sync_slots() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM sync_reservation_slots(OLD.reservation_id);
  ELSE
    PERFORM sync_reservation_slots(NEW.reservation_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reservations_sync_slots
  AFTER INSERT OR UPDATE OF status, starts_at, ends_at ON "reservations"
  FOR EACH ROW EXECUTE FUNCTION trg_reservations_sync_slots();
CREATE TRIGGER reservation_amenities_sync_slots
  AFTER INSERT OR DELETE ON "reservation_amenities"
  FOR EACH ROW EXECUTE FUNCTION trg_reservation_amenities_sync_slots();

-- Relleno de lo existente, tolerante: si algún dato histórico ya se solapa, se omite con un aviso
-- (el motor de reglas sigue protegiendo) en vez de abortar la migración.
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT r.id FROM reservations r
    WHERE r.status IN ('PENDING_APPROVAL', 'PENDING_PAYMENT', 'IN_REVIEW', 'CONFIRMED')
    ORDER BY r.created_at
  LOOP
    BEGIN
      PERFORM sync_reservation_slots(rec.id);
    EXCEPTION WHEN exclusion_violation THEN
      RAISE NOTICE 'reservation_amenity_slots: solape histórico omitido para la reserva %', rec.id;
    END;
  END LOOP;
END $$;

-- O7: índices para consultas de operación (colas, watchdog, SLA y listados con filtro por estado/fecha).
CREATE INDEX IF NOT EXISTS "reservations_tenant_id_status_starts_at_idx" ON "reservations"("tenant_id", "status", "starts_at");
CREATE INDEX IF NOT EXISTS "reservations_tenant_id_ends_at_idx" ON "reservations"("tenant_id", "ends_at");
CREATE INDEX IF NOT EXISTS "visits_tenant_id_check_in_at_idx" ON "visits"("tenant_id", "check_in_at");
CREATE INDEX IF NOT EXISTS "audit_logs_tenant_id_entity_entity_id_idx" ON "audit_logs"("tenant_id", "entity", "entity_id");
CREATE INDEX IF NOT EXISTS "payment_proofs_tenant_id_created_at_idx" ON "payment_proofs"("tenant_id", "created_at");
