#!/usr/bin/env bash
# Espera a que GET <url>/health responda 200 (WS7/O2). Uso: wait-for-health.sh <url-base> [intentos] [espera-seg]
set -euo pipefail
BASE="${1:-}"
ATTEMPTS="${2:-30}"
SLEEP="${3:-10}"
if [ -z "$BASE" ]; then
  echo "ERROR: falta la URL base (variable API_BASE_URL)." >&2
  exit 2
fi
BASE="${BASE%/}"
for i in $(seq 1 "$ATTEMPTS"); do
  CODE="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "${BASE}/health" || true)"
  if [ "$CODE" = "200" ]; then
    echo "OK: ${BASE}/health respondió 200 (intento ${i})."
    exit 0
  fi
  echo "Intento ${i}/${ATTEMPTS}: HTTP ${CODE:-000}; reintentando en ${SLEEP}s..."
  sleep "$SLEEP"
done
echo "ERROR: ${BASE}/health no respondió 200." >&2
exit 1
