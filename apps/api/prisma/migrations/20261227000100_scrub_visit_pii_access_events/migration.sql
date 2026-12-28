-- WS1/S7: los eventos de pase de visita guardaban el nombre del visitante en credential_code (PII).
UPDATE "access_events"
SET "credential_code" = 'PASE VISITA'
WHERE "reader_id" IS NULL
  AND "raw_payload" ->> 'kind' = 'VISIT'
  AND "credential_code" IS NOT NULL
  AND "credential_code" <> 'PASE VISITA';
