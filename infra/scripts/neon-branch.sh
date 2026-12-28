#!/usr/bin/env bash
# Crea una rama de Neon (punto de restauración instantáneo) antes de migrar. WS7/O3.
# Uso: NEON_API_KEY=... NEON_PROJECT_ID=... bash infra/scripts/neon-branch.sh [prefijo]
# Sin NEON_API_KEY no falla: avisa y sale 0 (ver docs/runbook-produccion.md para el paso manual).
set -euo pipefail

PREFIX="${1:-pre-migrate}"
if [ -z "${NEON_API_KEY:-}" ] || [ -z "${NEON_PROJECT_ID:-}" ]; then
  echo "AVISO: NEON_API_KEY/NEON_PROJECT_ID no configurados; se omite el respaldo por rama."
  echo "       Crea una rama manualmente en Neon antes de migrar (runbook, sección 'Despliegue seguro con Neon')."
  exit 0
fi

NAME="${PREFIX}-$(date -u +%Y%m%dT%H%M%SZ)"
API="${NEON_API_URL:-https://console.neon.tech/api/v2}"
RESPONSE="$(curl --fail --silent --show-error -X POST "${API}/projects/${NEON_PROJECT_ID}/branches" \
  -H "Authorization: Bearer ${NEON_API_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"branch\":{\"name\":\"${NAME}\"}}")"

BRANCH_ID="$(printf '%s' "$RESPONSE" | sed -n 's/.*"branch":{[^}]*"id":"\([^"]*\)".*/\1/p' | head -n1)"
if [ -z "$BRANCH_ID" ]; then
  echo "ERROR: Neon no devolvió el id de la rama." >&2
  exit 1
fi
echo "Rama de respaldo creada: ${NAME} (${BRANCH_ID})"
