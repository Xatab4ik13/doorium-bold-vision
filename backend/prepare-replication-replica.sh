#!/usr/bin/env bash
set -euo pipefail

# Run on Timeweb as root after prepare-replication-primary.sh succeeds on Yandex.
# The old data directory and a full dump are preserved; only the new incomplete
# directory may be removed by the automatic rollback.
if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root on Timeweb" >&2
  exit 1
fi
if [[ "${CONFIRM_DOORIUM_REPLICA:-}" != "yes" ]]; then
  echo "Set CONFIRM_DOORIUM_REPLICA=yes after the full backup and script review" >&2
  exit 1
fi

YANDEX_HOST="93.77.162.149"
YANDEX_USER="xatab"
YANDEX_KEY="/root/doorium-new"
REPL_USER="doorium_replica"
REPL_SLOT="doorium_timeweb"
PG_VERSION="18"
PG_CLUSTER="main"
DATA_DIR="/var/lib/postgresql/${PG_VERSION}/${PG_CLUSTER}"
BACKUP_DIR="/root/backups/doorium"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
OLD_DIR="${DATA_DIR}-before-replica-${TIMESTAMP}"
DUMP_FILE="${BACKUP_DIR}/timeweb-before-replica-${TIMESTAMP}.dump"
MOVED_OLD=0
SUCCESS=0

install -d -m 700 "${BACKUP_DIR}"
systemctl stop doorium-api.service 2>/dev/null || true
systemctl disable doorium-api.service 2>/dev/null || true

sudo -n -u postgres pg_dump -Fc doorium_db > "${DUMP_FILE}"
pg_restore --list "${DUMP_FILE}" > /dev/null
chmod 600 "${DUMP_FILE}"
printf 'Full pre-replica dump verified: %s (%s bytes)\n' "${DUMP_FILE}" "$(stat -c %s "${DUMP_FILE}")"

REQUIRED_BYTES="$(du -sb "${DATA_DIR}" | awk '{print $1}')"
AVAILABLE_BYTES="$(df --output=avail -B1 /var/lib/postgresql | tail -n 1 | tr -d ' ')"
if (( AVAILABLE_BYTES < REQUIRED_BYTES + 1073741824 )); then
  echo "Not enough free space for the old directory and the new replica" >&2
  exit 1
fi

REPL_PASSWORD="$(ssh -i "${YANDEX_KEY}" -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=yes \
  "${YANDEX_USER}@${YANDEX_HOST}" 'sudo -n cat /root/.doorium-replication-password')"
if [[ -z "${REPL_PASSWORD}" ]]; then
  echo "Replication password was not received" >&2
  exit 1
fi

rollback() {
  local exit_code=$?
  if [[ "${SUCCESS}" != "1" && "${MOVED_OLD}" == "1" ]]; then
    systemctl stop postgresql 2>/dev/null || true
    if [[ "${DATA_DIR}" == "/var/lib/postgresql/18/main" ]]; then
      rm -rf "${DATA_DIR}"
    fi
    mv "${OLD_DIR}" "${DATA_DIR}"
    systemctl start postgresql
    echo "Replica setup failed; the original Timeweb data directory was restored" >&2
  fi
  exit "${exit_code}"
}
trap rollback EXIT

systemctl stop postgresql
mv "${DATA_DIR}" "${OLD_DIR}"
MOVED_OLD=1
install -d -o postgres -g postgres -m 700 "${DATA_DIR}"

PGPASS_FILE="/var/lib/postgresql/.pgpass"
printf '%s:5432:replication:%s:%s\n' "${YANDEX_HOST}" "${REPL_USER}" "${REPL_PASSWORD}" > "${PGPASS_FILE}"
chown postgres:postgres "${PGPASS_FILE}"
chmod 600 "${PGPASS_FILE}"

sudo -n -u postgres pg_basebackup \
  --dbname="host=${YANDEX_HOST} port=5432 user=${REPL_USER} application_name=doorium_timeweb" \
  --pgdata="${DATA_DIR}" \
  --wal-method=stream \
  --progress \
  --write-recovery-conf \
  --slot="${REPL_SLOT}"

systemctl start postgresql
[[ "$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT pg_is_in_recovery()')" == "t" ]]
[[ "$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT status FROM pg_stat_wal_receiver')" == "streaming" ]]

SUCCESS=1
trap - EXIT
printf 'Timeweb is now a streaming read-only replica. Old data preserved at %s\n' "${OLD_DIR}"
