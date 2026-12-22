# Doorium ↔ PrimeDoor Bridge API

## Обзор

REST API мост для обмена заявками между Doorium и PrimeDoor.
Каждая CRM имеет эндпоинты для приёма/отправки заявок с аутентификацией по API-ключу.

## Настройка Doorium

Добавьте в `.env`:

```
BRIDGE_API_KEY=сгенерируйте_длинный_ключ_мин_32_символа
PRIMEDOOR_API_URL=https://api.primedoor.ru
PRIMEDOOR_API_KEY=ключ_который_primedoor_ожидает
```

## Настройка PrimeDoor

Добавьте в PrimeDoor аналогичные переменные:

```
BRIDGE_API_KEY=ключ_который_doorium_будет_отправлять
DOORIUM_API_URL=https://api.doorium.ru
DOORIUM_API_KEY=ключ_из_doorium_bridge_api_key
```

## Эндпоинты

### `POST /api/bridge/receive` — Приём заявки
**Заголовки:** `X-API-Key: <BRIDGE_API_KEY>`

```json
{
  "source_system": "doorium",
  "source_id": "uuid-заявки-в-doorium",
  "number": "REQ-042",
  "type": "measurement",
  "status": "new",
  "client_name": "Иванов Иван",
  "client_phone": "+79001234567",
  "client_address": "ул. Пушкина, д.1",
  "city": "Москва",
  "work_description": "Замер межкомнатных дверей",
  "photos": [],
  "interior_doors": 3,
  "entrance_doors": 1
}
```

**Ответ:** `{ "id": "uuid-в-primedoor", "number": "REQ-001" }`

### `PUT /api/bridge/status` — Обновление статуса
**Заголовки:** `X-API-Key: <BRIDGE_API_KEY>`

```json
{
  "source_system": "doorium",
  "source_id": "uuid-заявки-в-doorium",
  "status": "closed",
  "amount": 45000,
  "notes": "Готово"
}
```

### `POST /api/bridge/send/:id` — Отправка заявки (auth JWT)
Внутренний эндпоинт Doorium. Отправляет заявку в PrimeDoor.

### `POST /api/bridge/sync/:id` — Синхронизация статуса (auth JWT)
Внутренний эндпоинт Doorium. Синхронизирует текущий статус с PrimeDoor.

## Двусторонний обмен

Обе стороны уже содержат обработчики. На каждой стороне установите совместимые версии `server.js`, `bridgeComments.js` и `bridgeComments.sql`. Код из старого отдельного патча вставлять в сервер не требуется.

- `PUT /api/bridge/update/:id` принимает изменения. При обмене число пеналов передаётся между `pencil_cases` в Doorium и `penals` в PrimeDoor. Отсутствующее поле сохраняет старое значение. Пустое значение и ноль учитываются.
- `GET /api/bridge/status/:externalId` возвращает актуальные данные для ручной синхронизации. После обрыва связи при передаче заявки проверьте последнюю версию в обеих CRM и запустите ручную синхронизацию со стороны получателя. При конкурентных изменениях одного поля в разных CRM автоматического объединения нет.
- `POST /api/bridge/comments` принимает создание, изменение и удаление комментария для пары связанных заявок. При изменении локального комментария триггер заполняет `bridge_comment_outbox`, повторные версии отсеиваются через `bridge_comment_receipts`. Внешняя копия не ставится в очередь обратно. Для уже связанных заявок ручная синхронизация с каждой стороны отправит прошлые комментарии без массовых уведомлений.

Проверки в двух изолированных БД описаны в [integration](../integration/README.md).
