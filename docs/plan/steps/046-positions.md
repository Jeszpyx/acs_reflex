# Шаг 46. Positions: модель, CRUD, экран

**Фаза:** F · **Зависит от:** [45] · **Тип:** серверный + UI

## Цель

Второй справочник — целиком по образцам шагов 44–45. Заодно это проверка самих образцов: если здесь понадобится что-то принципиально новое, образец нужно поправить, а не обходить.

## Контекст

**Модель уже есть.** [`Position`](../../../packages/server/prisma/schema.prisma): `id`, `name @unique`, `createdAt`, `updatedAt`. Сидирование ([`activation.seed.ts`](../../../packages/server/src/modules/license/activation.seed.ts)) создаёт четыре должности. Миграция **не нужна**.

Должность — необязательное поле сотрудника с `onDelete: SetNull` ([README плана](../README.md#персоны)): при удалении должности она обнуляется у персон, запрета нет. Персоны появятся на шаге 57, поэтому сейчас удаление ничем не ограничено. Правило и тест на него появятся вместе со связью на шаге 57 — здесь дополнительных проверок не придумывай.

Права `positions.view` и `positions.manage`, события `position.created` / `updated` / `deleted` (шаблон `… {name}`) уже есть в каталогах.

**Отличие от устройств.** В таблице `events` нет колонки `positionId`. Для таких сущностей в модели `Event` есть универсальная пара `entityType` / `entityId`, но [`AuditWriter`](../../../packages/server/src/modules/audit/audit.writer.ts) её пока не заполняет.

## Что сделать

### 1. `AuditWriter`: цель `position`

1. В `AuditTarget` добавь поле `position?: Pick<Position, 'id' | 'name'>`.
2. `write` записывает её в `entityType: 'position'` и `entityId: id`.
3. Строку `'position'` вынеси в константу рядом (`AUDIT_ENTITY_TYPES` или похожее имя). Её же используй, когда таких сущностей станет больше.
4. Тест в [`audit.writer.spec.ts`](../../../packages/server/src/modules/audit/audit.writer.spec.ts): событие о должности содержит `entityType = 'position'` и её `id`.

### 2. Сервер: модуль `positions`

Структура — копия модуля устройств (шаг 44):

- `shared/src/schemas/position.ts`: `savePositionSchema = z.object({ name: directoryNameSchema })` и тип `PositionItem { id, name, createdAt, updatedAt }`;
- код ошибки `position.nameTaken` (409, `Должность «{name}» уже есть`, с `fieldErrors.name`);
- эндпоинты:
  - `GET /positions` и `GET /positions/:id` — право `positions.view`;
  - `POST /positions`, `PUT /positions/:id`, `DELETE /positions/:id` — право `positions.manage` и `CsrfGuard`;
- `PUT` без изменений ничего не записывает и событие не создаёт;
- при удалении событие пишется до удаления строки;
- список сортируется по `name`.

### 3. Клиент: экран `/positions`

Делай по чек-листу «Экран справочника» из `_PATTERNS.md` (шаг 45):

- `api/positions.ts`;
- `queryKeys.positions.all`;
- `routes/positions.tsx`;
- `components/positions/PositionForm.tsx`;
- пункт «Должности» в `NAV_SECTIONS` (раздел «Справочники», право `positions.view`);
- строки `position.*` в `SSE_INVALIDATION_MAP`;
- тексты `UI_MESSAGES.positions`.

Колонки: «Название», «Изменено». В подтверждении удаления поясни, что у сотрудников должность будет очищена (`UI_MESSAGES.positions.confirmDeleteMessage(name)`): так правило `SetNull` видно оператору до того, как он нажмёт кнопку.

### 4. Тесты

- `positions.service.spec.ts` (интеграционный):
  - создание и событие с `entityType` / `entityId`;
  - дубль имени → `position.nameTaken`;
  - сохранение без изменений не пишет событие;
  - удаление.
- `positions.controller.e2e.spec.ts` (через `createE2eApp`):
  - каждый эндпоинт без права → 403;
  - чтение с `positions.view`, мутации с `positions.manage`;
  - невалидный id → 400.

## Ограничения

- Модель не менять. Сортировку и ручной порядок должностей не добавлять — в плане их нет.
- Не проверять, есть ли сотрудники с этой должностью: правило появится на шаге 57 и работает через `SetNull`, а не через запрет.
- Никаких новых зависимостей и новых общих компонентов, если хватает сделанных на шаге 45. Если не хватает — поправь общий компонент, а не заводи второй.

## Паттерны

- Образцы: `modules/devices/` и `routes/devices.tsx`.
- Тексты — в `UI_MESSAGES`, ошибки — `AppException` из реестра.

## После

- `bun run test`, `bun run typecheck` (зелёные)
- Проверка кириллицы в клиенте — пусто (команда в AGENTS.md)
- Визуально (`bun run ui:check -- --route /positions`):
  - создать, переименовать, удалить должность;
  - оператор с `positions.view`: кнопки неактивны;
  - журнал показывает события о должностях.
- Отметить `[x]` на шаге 46 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Если на этом шаге захотелось скопировать `devices.tsx` целиком и поменять слова — это нормально, так и задумано. Общий «универсальный CRUD-экран» с конфигурацией не делай: у подразделений (дерево) и расписаний (редактор недели) экраны другие, и универсальный компонент пришлось бы ломать уже на следующем справочнике.
