# Шаг 34. Каталог типов событий

**Фаза:** E · **Зависит от:** [33] · **Тип:** shared

## Цель

Завести реестр типов событий в `shared` — единственный источник правды о том, какие события бывают, как они называются по-русски и кому видны. На него обопрутся `AuditWriter` (35), фильтрация SSE по правам (39) и журнал в UI (43).

## Контекст

Образец — [`permissions/catalog.ts`](../../../packages/shared/src/permissions/catalog.ts): объект `as const satisfies Record<...>`, производный тип-ключ, экспортированный массив всех значений, чистые функции рядом. Второй образец — [`errors/codes.ts`](../../../packages/shared/src/errors/codes.ts) с шаблонами сообщений и плейсхолдерами `{имя}`.

Шаг 33 дал таблицу `events` с колонкой `type: String` — сюда попадают ключи этого каталога. Enum в Prisma сознательно не использован: каталог пополняется без миграции.

Права — в [`PERMISSION_CATALOG`](../../../packages/shared/src/permissions/catalog.ts), тип `Permission`.

## Что сделать

### 1. `shared/src/events/catalog.ts`

Для каждого типа события:

- **ключ** в формате `домен.чтоСлучилось` (`persona.created`, `user.permissionsChanged`, `auth.loginFailed`) — тот же стиль, что у кодов ошибок, чтобы не держать в голове два соглашения;
- **группа** — для фильтра в журнале (шаг 43), по аналогии с `PERMISSION_GROUPS`;
- **`title`** — название по-русски;
- **`requiredPermission`** — право, без которого событие не видно ни в журнале, ни в SSE. Это ключевое поле шага: именно оно позволяет на шаге 39 не отдать `user.created` оператору без `users.view`;
- **`template`** — шаблон `summary` с плейсхолдерами, как в `codes.ts`. Переиспользуй механику подстановки: если `formatErrorMessage` годится с минимальным обобщением — вынеси общую функцию, а не копируй её.

Набор типов на этап 1 (минимум, дополни по ходу фаз F–H):

- аутентификация: `auth.loginSucceeded`, `auth.loginFailed`, `auth.logout`, `auth.sessionRevoked`;
- пользователи: `user.created`, `user.updated`, `user.deleted`, `user.permissionsChanged`, `user.passwordChanged`, `user.deactivated`;
- справочники: `position.*`, `department.*`, `schedule.*`, `accessGroup.*`, `device.*` — created/updated/deleted;
- персоны: `persona.created`, `persona.updated`, `persona.deleted`, `persona.restored`, `persona.bulkUpdated`;
- идентификаторы: `persona.cardAssigned`, `persona.cardRevoked`, `persona.plateAssigned`, `persona.plateRevoked`, `persona.pinSet`, `persona.pinCleared`, `persona.photoChanged`;
- система: `system.activated`, `system.started`, `system.eventsRotated`.

**`auth.loginFailed` и `auth.*` видны только по `users.view`**: журнал попыток входа — инструмент администратора, а не общая информация.

**Пин-код нигде не фигурирует** — ни в ключах с его значением, ни в шаблонах, ни в параметрах. `persona.pinSet` фиксирует сам факт, без значения (запрет №6 в AGENTS.md).

### 2. Хелперы

- `isEventType(value): value is EventType`;
- `visibleEventTypes(permissions: ReadonlySet<Permission>): EventType[]` — какие типы видны с данным набором прав. Нужен и диспетчеру SSE (39), и журналу (43);
- `formatEventSummary(type, params)` — подстановка в шаблон, по образцу `formatErrorMessage`.

Экспортируй всё из [`shared/src/index.ts`](../../../packages/shared/src/index.ts).

### 3. Тесты

`catalog.spec.ts` рядом, по образцу [`permissions/catalog.spec.ts`](../../../packages/shared/src/permissions/catalog.spec.ts):

- каждый тип события ссылается на существующее право из `PERMISSION_CATALOG` (тест, который поймает опечатку в `requiredPermission`);
- каждый тип принадлежит объявленной группе;
- `visibleEventTypes` с пустым набором прав возвращает пусто; с полным каталогом прав — все типы;
- `formatEventSummary` подставляет параметры, а плейсхолдер без параметра остаётся как есть (то же поведение, что у `formatErrorMessage`: видимая дыра в тексте лучше молчаливой пустоты);
- ключи соответствуют формату `домен.чтоСлучилось` (регулярное выражение).

## Ограничения

- Только `shared`. Ни серверного кода, ни записи событий — это шаги 35–36.
- Не заводить события для того, чего ещё нет и не планируется (синхронизация с устройствами — этап 2).
- Никаких новых зависимостей.
- Тексты по-русски — в каталоге (это словарь, ему там место), но не в компонентах и сервисах.

## Паттерны

- Структура каталога — как `PERMISSION_CATALOG`: `as const satisfies`, производный тип, чистые функции.
- Каждое правило — отдельный именованный тест.

## После

- `bun test` (зелёные)
- `bun run typecheck` (зелёные)
- Отметить `[x]` на шаге 34 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Поле `requiredPermission` у типа события — это то, что делает фильтрацию SSE по правам (шаг 39) декларативной вместо цепочки `if`. Продумай его сейчас: добавить право к типу потом легко, а переделать механизм фильтрации — нет.
