#!/usr/bin/env bash
# Restaura un volcado .sql en una base TEMPORAL del contenedor local 'mouvai-db' y verifica que sea legible.
# No toca la base 'mouvai'. WS7/O3. Uso: bash infra/scripts/restore-verify.sh <archivo.sql> [contenedor]
set -euo pipefail
DUMP="${1:-}"
CONTAINER="${2:-mouvai-db}"
if [ -z "$DUMP" ] || [ ! -f "$DUMP" ]; then
  echo "Uso: $0 <archivo.sql> [contenedor]" >&2
  exit 2
fi
DB="restore_verify_$(date +%s)"
PSQL=(docker exec -i "$CONTAINER" psql -U mouvai_owner -v ON_ERROR_STOP=0 -q)
cleanup() { docker exec "$CONTAINER" psql -U mouvai_owner -d postgres -c "DROP DATABASE IF EXISTS ${DB}" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker exec "$CONTAINER" psql -U mouvai_owner -d postgres -c "CREATE DATABASE ${DB}" >/dev/null
"${PSQL[@]}" -d "$DB" < "$DUMP" > /dev/null 2> "${TMPDIR:-/tmp}/restore-verify.err" || true
TABLES="$(docker exec "$CONTAINER" psql -U mouvai_owner -d "$DB" -Atc "select count(*) from information_schema.tables where table_schema='public'")"
TENANTS="$(docker exec "$CONTAINER" psql -U mouvai_owner -d "$DB" -Atc "select count(*) from tenants" 2>/dev/null || echo 0)"
MIGS="$(docker exec "$CONTAINER" psql -U mouvai_owner -d "$DB" -Atc "select count(*) from _prisma_migrations" 2>/dev/null || echo 0)"
echo "Tablas restauradas: ${TABLES} | tenants: ${TENANTS} | migraciones Prisma: ${MIGS}"
if [ "${TABLES}" -lt 10 ] || [ "${MIGS}" -lt 1 ]; then
  echo "ERROR: el respaldo no parece completo." >&2
  exit 1
fi
echo "OK: respaldo restaurable (base temporal ${DB} eliminada al terminar)."
