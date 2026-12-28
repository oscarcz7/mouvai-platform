#!/usr/bin/env bash
# Cifra un respaldo .sql (contiene PII) con una passphrase usando openssl AES-256-CBC + PBKDF2. WS7/O6.
# Uso: BACKUP_PASSPHRASE=... bash infra/scripts/encrypt-backup.sh <archivo.sql> [--remove-original]
# Genera <archivo>.sql.enc con permisos 600. NUNCA borra el original salvo que pidas --remove-original.
# Descifrar: openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in x.sql.enc -out x.sql -pass env:BACKUP_PASSPHRASE
set -euo pipefail
umask 077
IN="${1:-}"
if [ -z "$IN" ] || [ ! -f "$IN" ]; then
  echo "Uso: BACKUP_PASSPHRASE=... $0 <archivo.sql> [--remove-original]" >&2
  exit 2
fi
if [ -z "${BACKUP_PASSPHRASE:-}" ] || [ "${#BACKUP_PASSPHRASE}" -lt 16 ]; then
  echo "ERROR: BACKUP_PASSPHRASE es obligatoria (mínimo 16 caracteres)." >&2
  exit 2
fi
OUT="${IN}.enc"
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 600000 -in "$IN" -out "$OUT" -pass env:BACKUP_PASSPHRASE
chmod 600 "$OUT"
# Verifica que descifra y coincide antes de permitir borrar nada.
if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in "$OUT" -pass env:BACKUP_PASSPHRASE | cmp -s - "$IN"; then
  echo "ERROR: la verificación de descifrado falló; se conserva el original." >&2
  rm -f "$OUT"
  exit 1
fi
echo "Cifrado y verificado: $OUT"
if [ "${2:-}" = "--remove-original" ]; then
  rm -f "$IN"
  echo "Original eliminado por petición explícita."
else
  echo "El original NO se tocó. Cuando guardes la copia cifrada y la passphrase, bórralo tú."
fi
