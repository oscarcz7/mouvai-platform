#!/usr/bin/env bash
# WS8/P3: pruebas de humo de SOLO LECTURA contra la URL real (no crea datos, no usa credenciales).
# Uso: post-deploy-smoke.sh <API_URL> [WEB_URL]
# Comprueba: /health, /ready (BD), rutas protegidas sin token (401), webhook de Meta con token malo (403),
# pase público inválido (4xx), cabeceras de seguridad, CORS desde el web y que el web responda.
set -uo pipefail
API="${1:-}"; WEB="${2:-}"
if [ -z "$API" ]; then echo "Uso: $0 <API_URL> [WEB_URL]" >&2; exit 2; fi
API="${API%/}"; WEB="${WEB%/}"
FAILS=0
check() { # nombre esperado obtenido
  if [ "$2" = "$3" ]; then echo "  OK    $1 ($3)"; else echo "  FALLA $1 (esperado $2, obtenido $3)"; FAILS=$((FAILS+1)); fi
}
code() { curl --silent --output /dev/null --write-out '%{http_code}' --max-time 20 "$@" || true; }

echo "Smoke post-deploy · API=${API}${WEB:+ · WEB=${WEB}}"
check "GET /health" 200 "$(code "$API/health")"
READY="$(curl --silent --max-time 30 "$API/ready" || true)"
case "$READY" in *'"database":"ok"'*) echo "  OK    GET /ready (base de datos ok)";; *) echo "  FALLA GET /ready: ${READY:-sin respuesta}"; FAILS=$((FAILS+1));; esac
check "Ruta protegida sin token (/visits)" 401 "$(code "$API/visits")"
check "Ruta de gateway con token falso" 401 "$(code -H 'x-gateway-token: ngw_falso' "$API/access/gateway/commands")"
check "Webhook Meta con verify token malo" 403 "$(code "$API/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=malo&hub.challenge=x")"
check "Webhook Meta POST sin firma" 401 "$(code -X POST -H 'content-type: application/json' -d '{}' "$API/webhooks/whatsapp")"
PASS_CODE="$(code "$API/access/passes/token-invalido")"
case "$PASS_CODE" in 4??) echo "  OK    Pase público inválido rechazado ($PASS_CODE)";; *) echo "  FALLA Pase público inválido (obtenido $PASS_CODE)"; FAILS=$((FAILS+1));; esac
HDRS="$(curl --silent --head --max-time 20 "$API/health" | tr -d '\r' | tr 'A-Z' 'a-z')"
case "$HDRS" in *x-content-type-options:*nosniff*) echo "  OK    Cabecera X-Content-Type-Options";; *) echo "  FALLA falta X-Content-Type-Options"; FAILS=$((FAILS+1));; esac
case "$HDRS" in *strict-transport-security*) echo "  OK    Cabecera HSTS";; *) echo "  FALLA falta HSTS (¿la API responde por https?)"; FAILS=$((FAILS+1));; esac
if [ -n "$WEB" ]; then
  check "Web responde" 200 "$(code -L "$WEB/login")"
  ACAO="$(curl --silent --head --max-time 20 -X OPTIONS -H "Origin: $WEB" -H 'Access-Control-Request-Method: POST' "$API/auth/login" | tr -d '\r' | tr 'A-Z' 'a-z' | grep -c "access-control-allow-origin: $(echo "$WEB" | tr 'A-Z' 'a-z')")"
  check "CORS permite el origen del web" 1 "$ACAO"
fi
if [ "$FAILS" -gt 0 ]; then echo "Smoke post-deploy: $FAILS fallo(s)."; exit 1; fi
echo "Smoke post-deploy: TODO OK"
