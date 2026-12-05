# Doorium: основной Yandex и резерв Timeweb

## Текущая схема

- Основной writer, сайт, CRM и API: Yandex `93.77.162.149`.
- Резерв: Timeweb `186.246.6.178`; `doorium-api` должен быть остановлен и отключён до переключения.
- Файлы остаются в существующем S3.
- Существующий SSH-туннель не удалять, пока не проверена новая резервная схема.
- Никогда не запускать одновременно два пишущих backend.

Команды ниже предполагают PostgreSQL 18, кластер `main`, базу `doorium_db` и вход с Timeweb на Yandex по `/root/doorium-new` как `xatab`.

## Обновление основного Yandex без переключения

Запустить на Timeweb после появления изменений в GitHub:

```bash
ssh -i /root/doorium-new xatab@93.77.162.149 'curl -fsSL https://raw.githubusercontent.com/Xatab4ik13/doorium-bold-vision/main/backend/deploy-primary.sh -o /tmp/doorium-deploy-primary.sh && bash /tmp/doorium-deploy-primary.sh'
```

Скрипт проверяет сервер `doorium` и основную базу, запускает серверные тесты и собирает сайт до остановки API. Перед установкой сохраняет предыдущие файлы, сайт и проверяемый дамп базы в `/var/backups/doorium-deploy-*`; при ошибке установки возвращает прежние файлы. `.env`, DNS, реплика и резервный backend не меняются. Фактическое выполнение обновления нужно подтвердить выводом команды; проверки HTTP не заменяют проверки CRM под рабочими ролями.

## 1. Ежедневные проверенные копии на Timeweb

Выполняется на Timeweb после появления новых файлов в GitHub:

```bash
sudo rm -rf /tmp/doorium-reserve-src
sudo git clone --depth 1 https://github.com/Xatab4ik13/doorium-bold-vision.git /tmp/doorium-reserve-src
sudo install -m 700 /tmp/doorium-reserve-src/backend/backup-pull-from-yandex.sh /usr/local/sbin/doorium-backup-pull.sh
sudo cp /tmp/doorium-reserve-src/backend/doorium-backup.service /etc/systemd/system/doorium-backup.service
sudo cp /tmp/doorium-reserve-src/backend/doorium-backup.timer /etc/systemd/system/doorium-backup.timer
sudo systemctl daemon-reload
sudo /usr/local/sbin/doorium-backup-pull.sh
sudo systemctl enable --now doorium-backup.timer
sudo systemctl list-timers doorium-backup.timer --no-pager
```

Скрипт забирает `pg_dump` с Yandex в `/root/backups/doorium`, проверяет файл через `pg_restore --list` и хранит копии 14 дней. Старые копии удаляются только по имени `doorium-*.dump` после истечения срока.

## 2. Подготовить Yandex как primary

Команда перезапускает PostgreSQL на Yandex, поэтому выполнять в согласованное время. Backend сам продолжит работу после перезапуска БД.

```bash
sudo install -m 700 /tmp/doorium-update/backend/prepare-replication-primary.sh /root/prepare-replication-primary.sh
sudo CONFIRM_DOORIUM_PRIMARY=yes /root/prepare-replication-primary.sh
curl -fsS https://api.doorium.ru/health
```

Скрипт создаёт отдельную replication-роль, разрешает подключение только с `186.246.6.178/32`, создаёт слот `doorium_timeweb` и не удаляет данные. Пароль хранится только в `/root/.doorium-replication-password` с правами `600` и не выводится в терминал.

## 3. Создать streaming-реплику на Timeweb

Сначала проверить место и успешный primary:

```bash
df -h /var/lib/postgresql
ssh -i /root/doorium-new xatab@93.77.162.149 'sudo -n -u postgres psql -d doorium_db -tAc "SELECT pg_is_in_recovery(), pg_current_wal_lsn()"'
```

Ожидается `f` на Yandex. Затем на Timeweb:

```bash
sudo install -m 700 /tmp/doorium-reserve-src/backend/prepare-replication-replica.sh /root/prepare-replication-replica.sh
sudo CONFIRM_DOORIUM_REPLICA=yes /root/prepare-replication-replica.sh
```

Скрипт:

1. Останавливает и отключает Timeweb backend.
2. Делает и проверяет полный дамп старой базы.
3. Переименовывает старый каталог, не удаляя его.
4. Создаёт реплику через `pg_basebackup`.
5. При ошибке возвращает исходный каталог и запускает PostgreSQL обратно.

Проверка:

```bash
sudo -u postgres psql -d doorium_db -c "SELECT pg_is_in_recovery();"
sudo -u postgres psql -d doorium_db -c "SELECT status, sender_host, latest_end_lsn, latest_end_time FROM pg_stat_wal_receiver;"
sudo -u postgres psql -d doorium_db -tAc "SELECT COUNT(*) FROM requests;"
systemctl is-active doorium-api.service || true
```

Ожидается `t`, `streaming` и `inactive` у backend. Число заявок сверить с Yandex.

### Проверка репликации новой записи

На Yandex:

```bash
sudo -u postgres psql -d doorium_db -c "CREATE TABLE IF NOT EXISTS replication_probe(id integer PRIMARY KEY, checked_at timestamptz NOT NULL); INSERT INTO replication_probe VALUES (1, NOW()) ON CONFLICT (id) DO UPDATE SET checked_at = NOW();"
```

На Timeweb:

```bash
sudo -u postgres psql -d doorium_db -c "SELECT id, checked_at FROM replication_probe WHERE id = 1;"
```

После успешной проверки удалить только техническую таблицу на Yandex и убедиться, что удаление дошло до Timeweb:

```bash
ssh -i /root/doorium-new xatab@93.77.162.149 'sudo -n -u postgres psql -d doorium_db -c "DROP TABLE replication_probe;"'
sudo -u postgres psql -d doorium_db -tAc "SELECT to_regclass('public.replication_probe');"
```

Ожидается пустой результат.

## 4. Проверить восстановление из отдельной копии

База Timeweb — read-only реплика, поэтому тест идёт во временном отдельном кластере на порту 5433; реплика не затрагивается:

```bash
LATEST_DUMP=$(ls -1t /root/backups/doorium/doorium-*.dump | head -n 1)
sudo pg_createcluster 18 restoretest --port 5433 --start
sudo -u postgres createdb -p 5433 doorium_restore_test
sudo cat "$LATEST_DUMP" | sudo -u postgres pg_restore -p 5433 --no-owner -d doorium_restore_test
sudo -u postgres psql -p 5433 -d doorium_restore_test -tAc "SELECT COUNT(*) FROM requests;"
sudo pg_dropcluster 18 restoretest --stop
```

Число заявок должно совпасть с базой Yandex на момент копии. Временный кластер удаляется только после успешного чтения.

## 5. Резервный сайт и CRM на Timeweb

Сначала проверить текущий Nginx root и сертификаты:

```bash
sudo nginx -T | grep -E 'server_name (doorium.ru|crm.doorium.ru)|root |ssl_certificate '
```

Собрать актуальный frontend без изменения DNS:

```bash
sudo rm -rf /tmp/doorium-reserve-src
sudo git clone --depth 1 https://github.com/Xatab4ik13/doorium-bold-vision.git /tmp/doorium-reserve-src
cd /tmp/doorium-reserve-src
sudo npm install
sudo npm run build
```

Если Nginx root — `/var/www/doorium`, установить сборку с сохранением прежней версии:

```bash
sudo cp -a /var/www/doorium /var/www/doorium.before-reserve-$(date +%Y%m%d-%H%M%S)
sudo rsync -a --delete /tmp/doorium-reserve-src/dist/ /var/www/doorium/
sudo nginx -t && sudo systemctl reload nginx
```

Если root другой, использовать его вместо `/var/www/doorium`. Для PWA проверить:

```bash
curl -fsS -o /dev/null -w 'manifest %{http_code}\n' https://crm.doorium.ru/manifest.webmanifest
curl -fsS -o /dev/null -w 'service-worker %{http_code}\n' https://crm.doorium.ru/sw.js
```

Пока DNS указывает на Yandex, эти команды проверяют основной сервер. Резерв проверяется локально на Timeweb:

```bash
curl -kfsS --resolve crm.doorium.ru:443:127.0.0.1 https://crm.doorium.ru/manifest.webmanifest -o /dev/null -w 'reserve manifest %{http_code}\n'
```

Если сертификатов на Timeweb нет, их нужно безопасно скопировать с Yandex или выпустить отдельно до переключения; не запускать Certbot вслепую, пока DNS ведёт на другой сервер.

## 6. Ручное переключение Yandex → Timeweb

Перед переключением повторно запустить `install-reserve-frontend.sh`: он обновит копию сертификата и версию сайта на Timeweb.

Выполнять только в согласованное время. Пробное переключение не проводилось по решению пользователя (05.12.2026).

Основной путь — скрипт `failover-to-timeweb.sh`: он останавливает writer на Yandex до промоута Timeweb, ждёт воспроизведения журнала, и при любой ошибке до промоута сам возвращает writer на Yandex. Скрипт закрывает временный SSH-туннель, потому что он занимает порт API `3001`.

```bash
curl -fsSL https://raw.githubusercontent.com/Xatab4ik13/doorium-bold-vision/main/backend/failover-to-timeweb.sh -o /root/failover-to-timeweb.sh
chmod 700 /root/failover-to-timeweb.sh
CONFIRM_DOORIUM_FAILOVER=yes /root/failover-to-timeweb.sh
```

Ручные шаги ниже — резервный вариант, если скрипт недоступен.

1. Остановить writer на Yandex:

```bash
ssh -i /root/doorium-new xatab@93.77.162.149 'sudo systemctl stop doorium-api && sudo systemctl disable doorium-api'
```

2. На Yandex зафиксировать LSN, на Timeweb дождаться его воспроизведения:

```bash
# Yandex
ssh -i /root/doorium-new xatab@93.77.162.149 'sudo -n -u postgres psql -d doorium_db -tAc "SELECT pg_current_wal_lsn()"'
# Timeweb — latest_end_lsn должен достичь зафиксированного значения
sudo -u postgres psql -d doorium_db -c "SELECT status, latest_end_lsn, latest_end_time FROM pg_stat_wal_receiver;"
```

3. Промоутить Timeweb и только после этого запустить его backend:

```bash
sudo -u postgres psql -d doorium_db -c "SELECT pg_promote();"
sudo -u postgres psql -d doorium_db -tAc "SELECT pg_is_in_recovery();"
# Ожидается f
sudo systemctl enable --now doorium-api
curl -fsS https://api.doorium.ru/health
```

4. Переключить A-записи `doorium.ru`, `crm.doorium.ru`, `api.doorium.ru` на `186.246.6.178`. MX/TXT почты не менять.
5. Остановить `doorium-backup.timer`, пока копии не перенастроены на новый primary:

```bash
sudo systemctl disable --now doorium-backup.timer
```

## 7. Возврат на Yandex

**Нельзя просто запустить Yandex backend и вернуть DNS:** после промоута Timeweb базы разойдутся.

Основной путь — скрипт `failback-to-yandex.sh` на Timeweb: он сохраняет проверяемую копию живых данных Timeweb, останавливает Timeweb writer, восстанавливает Yandex в отдельную базу `doorium_db_new`, сверяет число заявок и владельца таблиц, и только затем меняет базы местами. Прежняя база Yandex переименовывается и сохраняется, не удаляется.

```bash
curl -fsSL https://raw.githubusercontent.com/Xatab4ik13/doorium-bold-vision/main/backend/failback-to-yandex.sh -o /root/failback-to-yandex.sh
chmod 700 /root/failback-to-yandex.sh
CONFIRM_DOORIUM_FAILBACK=yes /root/failback-to-yandex.sh
```

Если скрипт недоступен: сначала остановить Timeweb writer, затем пересоздать Yandex как реплику актуальной базы Timeweb через `pg_basebackup` либо выполнить проверенный `pg_rewind`. После синхронизации Yandex промоутится, Timeweb остаётся выключенным для записи, и только затем DNS возвращается на `93.77.162.149`.

До выполнения этой процедуры единственный writer — Timeweb.

## 8. Обязательные живые проверки

- Вход под admin, manager, partner, measurer и installer.
- Сохранение заявки и немедленное отображение без ручной перезагрузки.
- Календарь: смена месяца, открытие дня и заявки, отсутствие пропавших записей.
- Счётчики дашборда совпадают со списками, включая режим всех городов.
- Загрузка и просмотр файлов.
- Мост Doorium ↔ PrimeDoor в обе стороны, включая заметки и их очистку.
- Репликация новой записи, восстановление отдельной копии и контролируемое переключение без двух writers.
