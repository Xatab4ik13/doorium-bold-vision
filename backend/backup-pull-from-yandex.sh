#!/usr/bin/env bash
set -euo pipefail

YANDEX_HOST="${DOORIUM_YANDEX_HOST:-93.77.162.149}"
SSH_USER="${DOORIUM_SSH_USER:-xatab}"
SSH_KEY="${DOORIUM_SSH_KEY:-/root/doorium-new}"
BACKUP_DIR="${DOORIUM_BACKUP_DIR:-/root/backups/doorium}"
RETENTION_DAYS="${DOORIUM_BACKUP_RETENTION_DAYS:-14}"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
TMP_FILE="${BACKUP_DIR}/.doorium-${TIMESTAMP}.dump.tmp"
FINAL_FILE="${BACKUP_DIR}/doorium-${TIMESTAMP}.dump"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root on Timeweb" >&2
  exit 1
fi

install -d -m 700 "${BACKUP_DIR}"
exec 9>/run/doorium-backup.lock
if ! flock -n 9; then
  echo "Another Doorium backup is still running" >&2
  exit 1
fi

cleanup() { rm -f "${TMP_FILE}"; }
trap cleanup EXIT

ssh -i "${SSH_KEY}" \
  -o BatchMode=yes \
  -o ConnectTimeout=20 \
  -o StrictHostKeyChecking=yes \
  "${SSH_USER}@${YANDEX_HOST}" \
  'sudo -n -u postgres pg_dump -Fc doorium_db' > "${TMP_FILE}"

pg_restore --list "${TMP_FILE}" > /dev/null
if [[ ! -s "${TMP_FILE}" ]]; then
  echo "Backup is empty" >&2
  exit 1
fi

mv "${TMP_FILE}" "${FINAL_FILE}"
chmod 600 "${FINAL_FILE}"
find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'doorium-*.dump' -mtime "+${RETENTION_DAYS}" -delete
printf 'Verified Doorium backup: %s (%s bytes)\n' "${FINAL_FILE}" "$(stat -c %s "${FINAL_FILE}")"
