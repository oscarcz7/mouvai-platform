#!/usr/bin/env bash
# Uso: sudo ./uninstall-linux.sh [--purge]
#   --purge  además borra /opt/mouvai-gateway (incluido .env), /var/lib/mouvai-gateway y el usuario mouvai-gateway.
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Ejecuta este script con sudo: sudo ./uninstall-linux.sh" >&2
  exit 1
fi

SERVICE_NAME="mouvai-gateway"
systemctl disable --now "${SERVICE_NAME}" 2>/dev/null || true
rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
systemctl daemon-reload
echo "[OK] Servicio ${SERVICE_NAME} desinstalado."

if [[ "${1:-}" == "--purge" ]]; then
  rm -rf /opt/mouvai-gateway /var/lib/mouvai-gateway
  if id -u mouvai-gateway >/dev/null 2>&1; then userdel mouvai-gateway || true; fi
  if getent group mouvai-gateway >/dev/null; then groupdel mouvai-gateway 2>/dev/null || true; fi
  echo "[OK] Archivos, estado y usuario mouvai-gateway eliminados."
else
  echo "Se conservan /opt/mouvai-gateway (con .env) y el usuario mouvai-gateway. Usa --purge para borrarlos."
fi
