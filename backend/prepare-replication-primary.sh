#!/usr/bin/env bash
set -euo pipefail

# Run on Yandex 93.77.162.149 as root. No data is deleted.
if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root on the Doorium Yandex server" >&2
  exit 1
fi
if [[ "${CONFIRM_DOORIUM_PRIMARY:-}" != "yes" ]]; then
  echo "Set CONFIRM_DOORIUM_PRIMARY=yes after reviewing this script" >&2
  exit 1
fi

TIMEWEB_IP="186.246.6.178"
PUBLIC_IP="93.77.162.149"
# Yandex maps the public IP via NAT; PostgreSQL must bind to the VM's private interface address.
PRIVATE_IP="$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
if [[ -z "${PRIVATE_IP}" ]]; then
  echo "Could not detect the private IPv4 address" >&2
  exit 1
fi
REPL_USER="doorium_replica"
REPL_SLOT="doorium_timeweb"
SECRET_FILE="/root/.doorium-replication-password"

if [[ ! -s "${SECRET_FILE}" ]]; then
  openssl rand -hex 32 > "${SECRET_FILE}"
fi
chmod 600 "${SECRET_FILE}"
REPL_PASSWORD="$(cat "${SECRET_FILE}")"

PSQL=(sudo -n -u postgres psql -v ON_ERROR_STOP=1)
if [[ "$(${PSQL[@]} -tAc "SELECT 1 FROM pg_roles WHERE rolname='${REPL_USER}'")" == "1" ]]; then
  "${PSQL[@]}" -c "ALTER ROLE ${REPL_USER} LOGIN REPLICATION PASSWORD '${REPL_PASSWORD}'"
else
  "${PSQL[@]}" -c "CREATE ROLE ${REPL_USER} LOGIN REPLICATION PASSWORD '${REPL_PASSWORD}'"
fi

PG_HBA="$(${PSQL[@]} -tAc 'SHOW hba_file')"
HBA_LINE="host replication ${REPL_USER} ${TIMEWEB_IP}/32 scram-sha-256"
if ! grep -qF "${HBA_LINE}" "${PG_HBA}"; then
  printf '\n%s\n' "${HBA_LINE}" >> "${PG_HBA}"
fi

"${PSQL[@]}" -c "ALTER SYSTEM SET wal_level = 'replica'"
"${PSQL[@]}" -c "ALTER SYSTEM SET max_wal_senders = '10'"
"${PSQL[@]}" -c "ALTER SYSTEM SET max_replication_slots = '10'"
"${PSQL[@]}" -c "ALTER SYSTEM SET listen_addresses = 'localhost,${PRIVATE_IP}'"

if [[ "$(${PSQL[@]} -tAc "SELECT 1 FROM pg_replication_slots WHERE slot_name='${REPL_SLOT}'")" != "1" ]]; then
  "${PSQL[@]}" -c "SELECT pg_create_physical_replication_slot('${REPL_SLOT}')"
fi

systemctl restart postgresql
systemctl is-active --quiet postgresql
curl -fsS --max-time 20 https://api.doorium.ru/health > /dev/null
printf 'Yandex replication primary is ready; Timeweb access is limited to %s/32.\n' "${TIMEWEB_IP}"
