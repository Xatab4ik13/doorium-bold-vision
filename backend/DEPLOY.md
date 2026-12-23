# Развёртывание Doorium API на VPS

## Требования
- Ubuntu 22/24 с root-доступом
- Node.js 22+
- PostgreSQL 15+
- Nginx (reverse proxy)
- S3-совместимое хранилище (Timeweb S3)

## Обновление действующей CRM

Для действующего сервера сохраните резервную копию БД и файлов. Оставьте текущий `.env` вне репозитория и добавьте параметры из [.env.example](.env.example) для Doorium.

- Обновите API и веб-клиент вместе. До выкладки проверьте тип `users.pin`. По схеме это `TEXT`. Если в старой установке поле ограничено четырьмя символами, расширьте его до `TEXT` перед обновлением. Новые учётные данные в этом поле — хеши bcrypt. После первой смены пароля старая версия API не сможет проверить новый пароль. Для отката используйте совместимую версию.
- Существующие сеансы без версии пароля потребуют повторного входа. Сама установка не меняет пароли. Порядок перехода и выдачи описан в [инструкции для администратора](../docs/passwords.md).
- Настройте [Web Push, APNs и FCM](../docs/push-api.md). Ключи Apple и Google держите в закрытых файлах вне каталога сайта. Для нативной доставки приложения должны получить токены и зарегистрировать устройства в этом API.
- Задайте новый `DADATA_TOKEN` для [подсказок](../docs/address-api.md). Отзовите использованный ранее на сайте токен после переключения. Без нового токена адрес по-прежнему можно ввести вручную.
- Остановите старый бот, если он был запущен. Для PM2 выполните `pm2 delete doorium-bot`, затем `pm2 save` от пользователя, который им управлял. Для одноимённой службы systemd используйте `sudo systemctl disable --now doorium-bot`. Отзовите ненужные ключи старого бота и шлюза сообщений и уберите их из окружения. Старые данные учётных записей в БД сохраняются.
- Убедитесь, что установлена базовая миграция комментариев `2026-08_comments_and_extras.sql`. Не импортируйте исторические заметки повторно. Для [офлайн-синхронизации](../docs/sync-api.md) и [моста](BRIDGE.md) примените следующие три файла до запуска новой версии API. Используйте владельца таблиц либо администратора БД.

```bash
cd /var/www/api
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d doorium_db < migrations/sync_versions.sql
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -1 -d doorium_db -f - < bridgeComments.sql
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -1 -d doorium_db -f - < migrations/doorium_bridge_access.sql
```

При установке на основной сервер скрипт `bash backend/deploy-primary.sh` выполняет эти три шага сам после проверок и резервного копирования. Он берёт исходники из основной ветки GitHub. Скрипт рассчитан на существующий systemd-сервис и установленные зависимости API. При откате скрипт возвращает файлы, совместимые добавления к БД сохраняются. Для полного отката БД используйте резервную копию с учётом последующих записей.

Если обновляете вручную, замените весь комплект модулей сервера, SQL и package.json, удалите устаревшие bot.js и notify.js, обновите зависимости через `npm install --omit=dev` и перезапустите API. Проверьте доступ роли приложения к таблицам, создание таблиц пушей, работу очереди комментариев и `/health`. Затем обновите сайт. Для обмена комментариями обновите также PrimeDoor, включая файлы `bridgeComments.js` и `bridgeComments.sql`. Данные других CRM не копируйте в окружение Doorium.

## 1. Установка софта для новой БД

```bash
apt update && apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs postgresql postgresql-contrib nginx certbot python3-certbot-nginx
npm install -g pm2
```

## 2. Настройка PostgreSQL

```bash
sudo -u postgres psql
```

```sql
CREATE USER doorium WITH PASSWORD 'ваш_надёжный_пароль';
CREATE DATABASE doorium_db OWNER doorium;
\q
```

## 3. Создание таблиц

```bash
# Сначала скопируйте содержимое backend в /var/www/api.
cd /var/www/api
for file in schema.sql migrations/2026-08_comments_and_extras.sql migrations/sync_versions.sql bridgeComments.sql migrations/doorium_bridge_access.sql; do
  psql -X -h 127.0.0.1 -U doorium -v ON_ERROR_STOP=1 -d doorium_db -f "$file" || exit 1
done
```

## 4. Генерация пароля администратора

```bash
cd /var/www/api
node -e "require('bcrypt').hash('ВАШ_ПАРОЛЬ', 10).then(h => console.log(h))"
```

Вставьте полученный хеш в таблицу users:

```bash
sudo -u postgres psql -d doorium_db -c "UPDATE users SET password_hash = 'ПОЛУЧЕННЫЙ_ХЕШ' WHERE email = 'admin@doorium.ru'"
```

## 5. Настройка проекта

```bash
mkdir -p /var/www/api
cd /var/www/api

npm install --omit=dev

# Создайте .env файл
cp .env.example .env
nano .env
# Заполните все переменные (DATABASE_URL, JWT_SECRET, S3 ключи и т.д.)
```

### Генерация JWT_SECRET:
```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

### Генерация VAPID ключей (для push-уведомлений):
```bash
npx web-push generate-vapid-keys
```

## 6. Запуск через PM2

```bash
cd /var/www/api
pm2 start server.js --name doorium-api
pm2 save
pm2 startup
```

## 7. Nginx reverse proxy

Для новой установки создайте `/etc/nginx/sites-available/api.doorium.ru`. При обновлении проверьте также действующую конфигурацию HTTPS на основном и резервном серверах. Для `/api/upload` задайте лимит тела запроса 85 МБ, чтобы вместе с файлом размером 80 МБ поместились служебные поля multipart. При прежнем лимите 20 МБ Nginx вернёт HTTP 413 до обращения к API.

```nginx
server {
    listen 80;
    server_name api.doorium.ru;

    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection 'upgrade';
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_cache_bypass $http_upgrade;
    client_max_body_size 20M;

    location = /api/upload {
        client_max_body_size 85M;
        proxy_pass http://127.0.0.1:3001;
    }

    location / {
        proxy_pass http://127.0.0.1:3001;
    }
}
```

```bash
ln -s /etc/nginx/sites-available/api.doorium.ru /etc/nginx/sites-enabled/
nginx -t
systemctl reload nginx
```

## 8. SSL сертификат

Направьте DNS `api.doorium.ru` → IP вашего VPS, затем:

```bash
certbot --nginx -d api.doorium.ru
```

## 9. Проверка

```bash
curl https://api.doorium.ru/health
# Должно вернуть: {"status":"ok","db":"connected","s3":"..."}
```

## 10. Подключение фронтенда

Укажите адрес API в `VITE_API_URL` при сборке сайта. По умолчанию используется `https://api.doorium.ru`.

## Полезные команды

```bash
pm2 logs doorium-api     # Логи API
pm2 restart doorium-api  # Перезапуск API
pm2 status               # Статус процессов
```
