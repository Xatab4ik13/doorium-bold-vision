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
files=(server.js package.json topMeasurers.js requestAccess.js requestEvents.js requestNotifications.js
       bridgeComments.js bridgeComments.sql addressSuggestions.js sessionAuth.js push.js syncGuard.js
       loginGuard.js passwords.js issuePasswords.js)
retired=(notify.js bot.js)
# Build and test before interrupting the running API. No new runtime dependencies.
for file in "${files[@]}"; do test -s "$SRC/backend/$file"; done
NODE_PATH=/var/www/api/node_modules TZ=Europe/Moscow node --test "$SRC/backend/"*.test.cjs
if sudo -n systemctl is-active --quiet doorium-bot; then
  echo 'Сначала остановите и отключите старую службу doorium-bot.'
  exit 1
fi
cd "$SRC"
npm ci --no-audit --no-fund
npm run build
sudo -n nginx -t
sudo -n install -d -m 700 "$BACKUP"
sudo -n cp -a /var/www/doorium "$BACKUP/frontend"
for file in "${files[@]}" "${retired[@]}"; do
  if sudo -n test -f "/var/www/api/$file"; then sudo -n cp -a "/var/www/api/$file" "$BACKUP/$file"; fi
done
sudo -n -u postgres pg_dump -Fc doorium_db | sudo -n tee "$BACKUP/database.dump" > /dev/null
sudo -n pg_restore --list "$BACKUP/database.dump" > /dev/null
rollback() {
  trap - ERR
  echo "Обновление прервано, возвращаю предыдущую версию из $BACKUP"
  for file in "${files[@]}" "${retired[@]}"; do
    if sudo -n test -f "$BACKUP/$file"; then
      sudo -n cp -a "$BACKUP/$file" "/var/www/api/$file"
    else
      sudo -n rm -f -- "/var/www/api/$file"
    fi
  done
  sudo -n rsync -a --delete "$BACKUP/frontend/" /var/www/doorium/
  sudo -n systemctl restart doorium-api
}
trap rollback ERR
sudo -n systemctl stop doorium-api
# The comments migration is a prerequisite on older installations. Do not
# re-import historical notes on updates or change the production .env file.
sudo -n -u postgres psql -X -v ON_ERROR_STOP=1 -d doorium_db < "$SRC/backend/migrations/sync_versions.sql"
sudo -n -u postgres psql -X -v ON_ERROR_STOP=1 -1 -d doorium_db -f - < "$SRC/backend/bridgeComments.sql"
sudo -n -u postgres psql -X -v ON_ERROR_STOP=1 -1 -d doorium_db -f - < "$SRC/backend/migrations/doorium_bridge_access.sql"
for file in "${retired[@]}"; do
  if sudo -n test -f "/var/www/api/$file"; then sudo -n mv "/var/www/api/$file" "$BACKUP/retired-$file"; fi
done
for file in "${files[@]}"; do sudo -n cp "$SRC/backend/$file" "/var/www/api/$file"; done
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
