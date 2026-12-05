#!/usr/bin/env bash
# Run as root on the NEW Yandex VM (89.169.141.89).
#   key      — create SSH key for access to the old VM
#   prepare  — install software, copy files and a test DB copy; old VM keeps working
#   cutover  — stop API on old VM, move fresh DB, start API here (5–10 min downtime)
# Never changes DNS, .env content, Timeweb or the old VM data.
set -euo pipefail
OLD="${DOORIUM_OLD:-xatab@93.77.162.149}"
NEW_IP="89.169.141.89"
KEY=/root/.ssh/doorium-migrate
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new "$OLD")
[[ $EUID -eq 0 ]] || { echo 'Запускать от root (sudo -i).'; exit 1; }
[[ "$(hostname)" != "doorium" ]] || { echo 'Это старая машина doorium — запускать на новой.'; exit 1; }
MODE="${1:-}"

pull() { "${SSH[@]}" "sudo -n tar -C / -czf - $*" | tar -C / -xzf -; }
dbcopy() {
  sudo -u postgres psql -X -qc 'DROP DATABASE IF EXISTS doorium_db WITH (FORCE)'
  OWNER=$("${SSH[@]}" "sudo -n -u postgres psql -X -d doorium_db -tAc \"SELECT tableowner FROM pg_tables WHERE tablename='requests'\"")
  sudo -u postgres psql -X -tAc "SELECT 1 FROM pg_roles WHERE rolname='$OWNER'" | grep -q 1 || \
    "${SSH[@]}" "sudo -n -u postgres pg_dumpall --roles-only" | sudo -u postgres psql -X -q >/dev/null 2>&1 || true
  sudo -u postgres createdb -O "$OWNER" doorium_db
  "${SSH[@]}" "sudo -n -u postgres pg_dump -Fc doorium_db" | sudo -u postgres pg_restore -d doorium_db --no-owner --role="$OWNER"
  OLDN=$("${SSH[@]}" "sudo -n -u postgres psql -X -d doorium_db -tAc 'SELECT count(*) FROM requests'")
  NEWN=$(sudo -u postgres psql -X -d doorium_db -tAc 'SELECT count(*) FROM requests')
  echo "Заявок: старая $OLDN, новая $NEWN"; [[ "$OLDN" == "$NEWN" ]]
}
waitapi() { for _ in $(seq 1 30); do curl -fsS --max-time 3 --resolve api.doorium.ru:443:127.0.0.1 -o /dev/null https://api.doorium.ru/health 2>/dev/null && return 0; sleep 1; done; return 1; }
check() {
  for h in doorium.ru crm.doorium.ru; do curl -fsS --resolve "$h:443:127.0.0.1" -o /dev/null -w "$h: %{http_code}\n" "https://$h/"; done
  curl -fsS --resolve api.doorium.ru:443:127.0.0.1 -w '\n' https://api.doorium.ru/health
}

case "$MODE" in
key)
  [[ -f $KEY ]] || ssh-keygen -t ed25519 -N '' -f "$KEY" -q
  echo 'Добавьте строку ниже на СТАРОЙ машине в ~xatab/.ssh/authorized_keys:'; cat "$KEY.pub" ;;
prepare)
  "${SSH[@]}" true
  apt-get update -q
  apt-get install -yq curl ca-certificates gnupg rsync nginx postgresql
  if ! node -v 2>/dev/null | grep -q '^v20'; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -; apt-get install -yq nodejs; fi
  PGV=$(ls /etc/postgresql | sort -n | tail -1); echo "PostgreSQL $PGV, Node $(node -v)"
  systemctl stop nginx || true
  pull /var/www /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/letsencrypt \
       /etc/systemd/system/doorium-api.service
  "${SSH[@]}" "ls /etc/systemd/system/doorium-backup.* >/dev/null 2>&1" && pull /etc/systemd/system/doorium-backup.service /etc/systemd/system/doorium-backup.timer || true
  "${SSH[@]}" "ls /usr/local/bin/doorium-* >/dev/null 2>&1" && pull '/usr/local/bin/doorium-*' || true
  apt-get install -yq certbot python3-certbot-nginx || true
  (cd /var/www/api && [[ -f package.json ]] && npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund || true)
  systemctl daemon-reload
  dbcopy
  nginx -t; systemctl enable --now nginx
  systemctl enable doorium-api; systemctl restart doorium-api
  waitapi || { journalctl -u doorium-api -n 40 --no-pager; systemctl disable --now doorium-api; echo 'API не запустился — пришлите вывод выше.'; exit 1; }
  systemctl disable --now doorium-api   # test copy only; real start happens in cutover
  echo 'Подготовка прошла, API проверен и снова выключен. Старая машина работает. Дальше: bash migrate-to-new-vm.sh cutover' ;;
cutover)
  "${SSH[@]}" "sudo -n systemctl stop doorium-api && sudo -n systemctl disable doorium-api && sudo -n systemctl disable --now doorium-backup.timer 2>/dev/null; true"
  trap 'echo "Ошибка — возвращаю API на старую машину"; "${SSH[@]}" "sudo -n systemctl enable --now doorium-api"; systemctl stop doorium-api || true' ERR
  pull /var/www/api/uploads 2>/dev/null || true
  dbcopy
  systemctl enable --now doorium-api
  waitapi
  check
  systemctl enable --now doorium-backup.timer 2>/dev/null || true
  trap - ERR
  echo "Готово. Теперь в DNS Timeweb A-записи @, crm, api → $NEW_IP (MX/TXT не трогать). Старая машина цела, API на ней выключен." ;;
*) echo 'Использование: bash migrate-to-new-vm.sh key|prepare|cutover'; exit 1 ;;
esac
