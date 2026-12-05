#!/usr/bin/env bash
set -euo pipefail

# Controlled failback Timeweb -> Yandex. Run on Timeweb as root.
# The live data is copied to Yandex as a verified dump; the previous Yandex
# database is renamed and kept, never deleted. Ownership of the restored
# objects is compared with the old database so the backend keeps its rights.
if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root on Timeweb" >&2
  exit 1
fi
if [[ "${CONFIRM_DOORIUM_FAILBACK:-}" != "yes" ]]; then
  echo "Set CONFIRM_DOORIUM_FAILBACK=yes after reviewing the script" >&2
  exit 1
fi

YANDEX_HOST="93.77.162.149"
YANDEX_USER="xatab"
YANDEX_KEY="/root/doorium-new"
BACKUP_DIR="/root/backups/doorium"
TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
LIVE_DUMP="${BACKUP_DIR}/timeweb-live-${TIMESTAMP}.dump"
REMOTE_DUMP="/root/doorium-failback-${TIMESTAMP}.dump"
SSH_OPTS=(-i "${YANDEX_KEY}" -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=yes)

if [[ "$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT pg_is_in_recovery()')" != "f" ]]; then
  echo "Timeweb is still a read-only replica; failback is not needed" >&2
  exit 1
fi

TW_COUNT="$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT COUNT(*) FROM requests')"
echo "Заявок на Timeweb: ${TW_COUNT}"

echo '=== 1. Проверяемая копия живых данных Timeweb ==='
install -d -m 700 "${BACKUP_DIR}"
sudo -n -u postgres pg_dump -Fc doorium_db > "${LIVE_DUMP}"
pg_restore --list "${LIVE_DUMP}" > /dev/null
chmod 600 "${LIVE_DUMP}"
printf 'Копия живых данных: %s (%s bytes)\n' "${LIVE_DUMP}" "$(stat -c %s "${LIVE_DUMP}")"

echo '=== 2. Останавливаем writer на Timeweb ==='
systemctl stop doorium-api.service
systemctl disable doorium-api.service

echo '=== 3. Передаём копию на Yandex ==='
cat "${LIVE_DUMP}" | ssh "${SSH_OPTS[@]}" "${YANDEX_USER}@${YANDEX_HOST}" \
  "sudo -n tee ${REMOTE_DUMP} > /dev/null && sudo -n chmod 600 ${REMOTE_DUMP}"

echo '=== 4. Восстанавливаем Yandex из копии ==='
ssh "${SSH_OPTS[@]}" "${YANDEX_USER}@${YANDEX_HOST}" \
  "bash -s -- '${TIMESTAMP}' '${TW_COUNT}'" <<'REMOTE'
set -e
TS="$1"
TW_COUNT="$2"
DUMP="/root/doorium-failback-${TS}.dump"

sudo systemctl stop doorium-api.service
sudo systemctl disable doorium-api.service

OWNER="$(sudo -n -u postgres psql -tAc "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='doorium_db'")"
OLD_TABLE_OWNER="$(sudo -n -u postgres psql -tAc "SELECT tableowner FROM pg_tables WHERE tablename='requests'")"

sudo -n -u postgres psql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'doorium_db' AND pid <> pg_backend_pid()"
sudo -n -u postgres dropdb --if-exists doorium_db_new
sudo -n -u postgres createdb -O "${OWNER}" doorium_db_new
sudo -n -u postgres pg_restore --exit-on-error -d doorium_db_new "${DUMP}"

NEW_COUNT="$(sudo -n -u postgres psql -d doorium_db_new -tAc 'SELECT COUNT(*) FROM requests')"
NEW_TABLE_OWNER="$(sudo -n -u postgres psql -d doorium_db_new -tAc "SELECT tableowner FROM pg_tables WHERE tablename='requests'")"
echo "Заявок на Yandex после восстановления: ${NEW_COUNT} (ожидалось ${TW_COUNT})"
echo "Владелец таблицы requests: было ${OLD_TABLE_OWNER}, стало ${NEW_TABLE_OWNER}"

if [[ "${NEW_COUNT}" != "${TW_COUNT}" || "${NEW_TABLE_OWNER}" != "${OLD_TABLE_OWNER}" ]]; then
  echo "Проверка не пройдена; старая база Yandex цела, переключение не выполнялось" >&2
  sudo -n -u postgres dropdb --if-exists doorium_db_new
  exit 1
fi

sudo -n -u postgres psql -c "ALTER DATABASE doorium_db RENAME TO \"doorium_db_old_${TS}\""
sudo -n -u postgres psql -c "ALTER DATABASE doorium_db_new RENAME TO doorium_db"
sudo systemctl enable --now doorium-api.service
REMOTE

echo '=== 5. Возвращаем Timeweb в роль реплики ==='
if [[ -x /root/prepare-replication-replica.sh ]]; then
  CONFIRM_DOORIUM_REPLICA=yes /root/prepare-replication-replica.sh
else
  echo 'Запустите /root/prepare-replication-replica.sh, чтобы вернуть Timeweb в режим реплики' >&2
fi

echo '=== 6. Ежедневные копии снова идут с Yandex ==='
systemctl enable --now doorium-backup.timer 2>/dev/null || true

echo '=== Проверка Yandex напрямую, без учёта DNS ==='
curl -fsS --resolve api.doorium.ru:443:93.77.162.149 -o /dev/null -w 'API на Yandex: %{http_code}\n' https://api.doorium.ru/health
curl -fsS --resolve doorium.ru:443:93.77.162.149 -o /dev/null -w 'Сайт на Yandex: %{http_code}\n' https://doorium.ru/
curl -fsS --resolve crm.doorium.ru:443:93.77.162.149 -o /dev/null -w 'CRM на Yandex: %{http_code}\n' https://crm.doorium.ru/
echo 'Переключите A-записи doorium.ru, crm.doorium.ru и api.doorium.ru обратно на 93.77.162.149 (MX/TXT не менять).'
