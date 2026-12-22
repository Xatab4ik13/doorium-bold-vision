# Проверка обмена Doorium и PrimeDoor

Используйте Node.js 22. Из каталога `integration` установите зависимости и укажите путь к совместимой локальной копии репозитория `doorway-dynamics`. По умолчанию тесты ожидают каталог `prime` рядом с корнем Doorium.

```sh
npm install --ignore-scripts
PRIMEDOOR_REPO=/path/to/doorway-dynamics npm test
```

Две локальные базы PGlite и подменённый транспорт проверяют создание и обновление заявки в обоих направлениях, правки и удаление комментариев, потерю ответа и повторную доставку. Дополнительные тесты серверного кода запускаются из корня Doorium после установки зависимостей в `backend` и `integration`.

```sh
TZ=Europe/Moscow node --test backend/*.test.cjs
NODE_PATH="$PWD/integration/node_modules" TZ=Europe/Moscow node --test backend/tests/*.cjs
```

Рабочие серверы, файлы ключей и устройства сотрудников не нужны.
