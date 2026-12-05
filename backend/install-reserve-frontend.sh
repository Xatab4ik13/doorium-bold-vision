#!/usr/bin/env bash
set -euo pipefail
# Run on Timeweb as root. Installs the reserve site/CRM; DNS and Yandex are not changed.
YANDEX="xatab@93.77.162.149"
KEY="/root/doorium-new"
SSL_DIR="/etc/nginx/ssl/doorium.ru"
SRC="/tmp/doorium-reserve-src"

echo '=== Сертификат с Yandex ==='
install -d -m 700 "${SSL_DIR}"
ssh -i "${KEY}" -o BatchMode=yes "${YANDEX}" 'sudo -n cat /etc/letsencrypt/live/doorium.ru/fullchain.pem' > "${SSL_DIR}/fullchain.pem.new"
ssh -i "${KEY}" -o BatchMode=yes "${YANDEX}" 'sudo -n cat /etc/letsencrypt/live/doorium.ru/privkey.pem' > "${SSL_DIR}/privkey.pem.new"
openssl x509 -in "${SSL_DIR}/fullchain.pem.new" -noout -subject -enddate
mv "${SSL_DIR}/fullchain.pem.new" "${SSL_DIR}/fullchain.pem"
mv "${SSL_DIR}/privkey.pem.new" "${SSL_DIR}/privkey.pem"
chmod 600 "${SSL_DIR}/privkey.pem"

echo '=== Сборка сайта ==='
rm -rf "${SRC}"
git clone --depth 1 https://github.com/Xatab4ik13/doorium-bold-vision.git "${SRC}"
cd "${SRC}"
npm install --no-audit --no-fund
npm run build

if [[ -d /var/www/doorium ]]; then
  cp -a /var/www/doorium "/var/www/doorium.before-reserve-$(date +%Y%m%d-%H%M%S)"
fi
install -d /var/www/doorium
rsync -a --delete "${SRC}/dist/" /var/www/doorium/

echo '=== Nginx ==='
cat > /etc/nginx/sites-available/doorium.ru <<'NGINX'
server {
  listen 80;
  server_name doorium.ru crm.doorium.ru;
  return 301 https://$host$request_uri;
}
server {
  listen 443 ssl;
  server_name doorium.ru crm.doorium.ru;
  root /var/www/doorium;
  index index.html;
  ssl_certificate /etc/nginx/ssl/doorium.ru/fullchain.pem;
  ssl_certificate_key /etc/nginx/ssl/doorium.ru/privkey.pem;
  include /etc/letsencrypt/options-ssl-nginx.conf;
  ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;
  location /assets/ { expires 1y; add_header Cache-Control "public, immutable"; try_files $uri =404; }
  location / { add_header Cache-Control "no-cache"; try_files $uri $uri/ /index.html; }
}
NGINX
ln -sf /etc/nginx/sites-available/doorium.ru /etc/nginx/sites-enabled/doorium.ru
nginx -t
systemctl reload nginx
# Reload is asynchronous: wait until the new certificate is served before checking.
for _ in $(seq 1 20); do
  if echo | openssl s_client -connect 127.0.0.1:443 -servername doorium.ru 2>/dev/null | openssl x509 -noout -subject 2>/dev/null | grep -q 'CN *= *doorium.ru'; then
    break
  fi
  sleep 1
done

echo '=== Проверка резерва локально ==='
for host in doorium.ru crm.doorium.ru; do
  curl -fsS --resolve "${host}:443:127.0.0.1" -o /dev/null -w "${host}: %{http_code}\n" "https://${host}/"
done
curl -fsS --resolve crm.doorium.ru:443:127.0.0.1 -o /dev/null -w 'manifest: %{http_code}\n' https://crm.doorium.ru/manifest.webmanifest
curl -fsS --resolve crm.doorium.ru:443:127.0.0.1 -o /dev/null -w 'service-worker: %{http_code}\n' https://crm.doorium.ru/sw.js
echo 'Резервный сайт и CRM на Timeweb готовы. DNS не менялся.'
