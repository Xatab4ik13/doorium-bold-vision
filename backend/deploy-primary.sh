#!/usr/bin/env bash
set -euo pipefail
# Run on the Yandex primary with sudo. Never modifies .env, DNS or the replica.
[[ "$(hostname)" == "doorium" ]] || { echo 'Ошибка: запускать только на основном Yandex (doorium).'; exit 1; }
[[ "$(sudo -n -u postgres psql -X -d doorium_db -tAc 'SELECT pg_is_in_recovery()')" == 'f' ]] || { echo 'Ошибка: база не является основной.'; exit 1; }
SRC=$(mktemp -d /tmp/doorium-deploy.XXXXXX)
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP="/var/backups/doorium-deploy-${STAMP}"
git clone --depth 1 https://github.com/Xatab4ik13/doorium-bold-vision.git "$SRC"
node --check "$SRC/backend/server.js"
node --test "$SRC/backend/server.requests.test.cjs" "$SRC/backend/server.bridge.test.cjs"
cd "$SRC"
npm ci --no-audit --no-fund
npm run build
sudo -n nginx -t
sudo -n install -d -m 700 "$BACKUP"
sudo -n cp -a /var/www/doorium "$BACKUP/frontend"
for file in server.js notify.js topMeasurers.js; do sudo -n cp -a "/var/www/api/$file" "$BACKUP/$file"; done
sudo -n -u postgres pg_dump -Fc doorium_db | sudo -n tee "$BACKUP/database.dump" > /dev/null
sudo -n pg_restore --list "$BACKUP/database.dump" > /dev/null
rollback() {
  echo "Обновление прервано, возвращаю предыдущую версию из $BACKUP"
  for file in server.js notify.js topMeasurers.js; do sudo -n cp -a "$BACKUP/$file" "/var/www/api/$file"; done
  sudo -n rsync -a --delete "$BACKUP/frontend/" /var/www/doorium/
  sudo -n systemctl restart doorium-api
}
trap rollback ERR
sudo -n systemctl stop doorium-api
for file in server.js notify.js topMeasurers.js; do sudo -n cp "$SRC/backend/$file" "/var/www/api/$file"; done
sudo -n rsync -a --delete "$SRC/dist/" /var/www/doorium/
sudo -n systemctl start doorium-api
healthy=0
for _ in $(seq 1 20); do
  if curl --max-time 5 -fsS https://api.doorium.ru/health > /dev/null; then healthy=1; break; fi
  sleep 1
done
[[ "$healthy" == 1 ]]
for path in https://doorium.ru/ https://crm.doorium.ru/ https://crm.doorium.ru/manifest.webmanifest https://crm.doorium.ru/sw.js; do
  curl --max-time 15 -fsS -o /dev/null -w "$path %{http_code}\n" "$path"
done
trap - ERR
echo "Основной Yandex обновлён. Резерв не включался. Копия прежней версии: $BACKUP"