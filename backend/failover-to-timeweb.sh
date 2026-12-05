#!/usr/bin/env bash
set -euo pipefail

# Controlled failover Yandex -> Timeweb. Run on Timeweb as root.
# The Yandex writer is stopped BEFORE Timeweb may accept writes, so two writers
# can never be active at the same time. If anything fails before promotion,
# the writer is returned to Yandex automatically.
if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root on Timeweb" >&2
  exit 1
fi
if [[ "${CONFIRM_DOORIUM_FAILOVER:-}" != "yes" ]]; then
  echo "Set CONFIRM_DOORIUM_FAILOVER=yes after reviewing the script" >&2
  exit 1
fi

YANDEX_HOST="93.77.162.149"
YANDEX_USER="xatab"
YANDEX_KEY="/root/doorium-new"
TIMEWEB_IP="186.246.6.178"
API_PORT="3001"
SSH_OPTS=(-i "${YANDEX_KEY}" -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=yes)

if [[ "$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT pg_is_in_recovery()')" != "t" ]]; then
  echo "Timeweb is not a read-only replica; nothing was changed" >&2
  exit 1
fi
if systemctl is-active --quiet doorium-api.service; then
  echo "Timeweb backend is already running; nothing was changed" >&2
  exit 1
fi

PROMOTED=0
rollback() {
  local code=$?
  if [[ "${PROMOTED}" != "1" ]]; then
    echo "Failover stopped before promotion: returning the writer to Yandex" >&2
    ssh "${SSH_OPTS[@]}" "${YANDEX_USER}@${YANDEX_HOST}" \
      'sudo systemctl enable --now doorium-api.service' || true
  fi
  exit "${code}"
}
trap rollback EXIT

echo '=== 1. Останавливаем writer на Yandex ==='
ssh "${SSH_OPTS[@]}" "${YANDEX_USER}@${YANDEX_HOST}" \
  'sudo systemctl stop doorium-api.service && sudo systemctl disable doorium-api.service'

echo '=== 2. Ждём, пока Timeweb догонит Yandex ==='
LSN="$(ssh "${SSH_OPTS[@]}" "${YANDEX_USER}@${YANDEX_HOST}" \
  'sudo -n -u postgres psql -d doorium_db -tAc "SELECT pg_current_wal_lsn()"')"
echo "Позиция Yandex: ${LSN}"
SYNCED=0
for _ in $(seq 1 60); do
  if [[ "$(sudo -n -u postgres psql -d doorium_db -tAc \
      "SELECT pg_wal_lsn_diff('${LSN}', pg_last_wal_replay_lsn()) <= 0")" == "t" ]]; then
    SYNCED=1
    break
  fi
  sleep 2
done
if [[ "${SYNCED}" != "1" ]]; then
  echo "Timeweb не догнал позицию Yandex за 2 минуты" >&2
  exit 1
fi

echo '=== 3. Делаем Timeweb основной базой ==='
sudo -n -u postgres psql -d doorium_db -c "SELECT pg_promote(wait := true, wait_seconds := 60)"
if [[ "$(sudo -n -u postgres psql -d doorium_db -tAc 'SELECT pg_is_in_recovery()')" != "f" ]]; then
  echo "Promotion failed" >&2
  exit 1
fi
PROMOTED=1
trap - EXIT

echo '=== 4. Освобождаем порт API и запускаем Timeweb backend ==='
if ss -ltnp | grep -q ":${API_PORT} "; then
  echo "Порт ${API_PORT} занят (временный SSH-туннель) — закрываем его:"
  ss -ltnp | grep ":${API_PORT} " || true
  pkill -f "ssh.*-L.*${API_PORT}" || true
  sleep 2
fi
systemctl enable --now doorium-api.service
sleep 4

echo '=== 5. Ежедневные копии с Yandex больше не нужны ==='
systemctl disable --now doorium-backup.timer 2>/dev/null || true

echo '=== Проверка резерва локально на Timeweb ==='
curl -fsS --resolve api.doorium.ru:443:127.0.0.1 -o /dev/null -w 'API: %{http_code}\n' https://api.doorium.ru/health
for host in doorium.ru crm.doorium.ru; do
  curl -fsS --resolve "${host}:443:127.0.0.1" -o /dev/null -w "${host}: %{http_code}\n" "https://${host}/"
done
printf 'Timeweb теперь основной. Переключите A-записи doorium.ru, crm.doorium.ru и api.doorium.ru на %s (MX/TXT не менять).\n' "${TIMEWEB_IP}"
echo 'Yandex остаётся выключенным для записи. Возврат: /root/failback-to-yandex.sh'
