# Шаг 130. Зоны: справочник (сервер)

**Этап:** 3, фаза P · **Зависит от:** — · **Тип:** серверный

## Цель

Справочник зон объекта: создать, переименовать, скрыть, восстановить. Зоны пока ни на что не влияют — двери к ним
привяжет шаг 131, доступ — шаг 137.

Прочитай перед началом: [stage3-territories.md](../stage3-territories.md) (разделы «Принятые решения», «Модель
данных») и [ADR-0025](../../adr/0025-territories-and-door-placement.md), п. 1–3.

## Контекст

Образец модуля целиком — `modules/positions/` (шаг 46) и чек-лист [PATTERNS, «Экран справочника»](../../PATTERNS.md).
Два отличия от должностей — **не упусти их**:

1. **`id` — `Int`, а не UUID** (ADR-0025, п. 2). Номер зоны будет записан в каждую строку прохода. Поэтому
   `entityIdSchema` (UUID) для зон не подходит — нужна своя схема параметра пути.
2. **Зона не удаляется физически, а скрывается** (`deleted_at`) — ADR-0025, п. 3. Строки журнала будут ссылаться на
   зону навсегда.

## Что сделать

### 1. Модель и миграция

`schema.prisma`:

```prisma
/// Зона объекта (этап 3, ADR-0025): плоский список. Номер — Int, а не UUID:
/// пишется в каждую строку прохода (events.from/to_territory_id, шаг 134).
/// Не удаляется физически — скрывается (deleted_at): на неё ссылаются события.
model Territory {
  id          Int       @id @default(autoincrement())
  name        String
  description String?
  deletedAt   DateTime? @map("deleted_at")
  createdAt   DateTime  @default(now()) @map("created_at")
  updatedAt   DateTime  @updatedAt @map("updated_at")

  @@map("territories")
}
```

`cd packages/server && bunx --bun prisma migrate dev --create-only --name territories`, затем допиши в
`migration.sql` руками:

```sql
-- Имя уникально среди нескрытых: скрытую «Склад» можно завести заново.
CREATE UNIQUE INDEX "territories_name_active_key" ON "territories" ("name") WHERE "deleted_at" IS NULL;
```

Потом `bunx --bun prisma migrate dev` (применить). `@unique` на `name` в схеме **не ставь**: нужен частичный индекс.

### 2. Shared

- `shared/src/schemas/territory.ts`:
  - `territoryIdParamSchema = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) })` — параметр
    пути; сообщение ошибки — `'Некорректный идентификатор'`;
  - `saveTerritorySchema = z.object({ name: directoryNameSchema, description: <как у группы доступа: trim, max 500,
    пустая → null> })`;
  - `TerritoryItem { id: number; name; description; deleted: boolean; deviceCount: number; createdAt; updatedAt }`.
    `deviceCount` до шага 131 всегда `0` — заведи поле сразу, чтобы экран не менял тип.
  - экспорт из `shared/src/index.ts`.
- Права — `permissions/catalog.ts`: группа `territories: 'Территории'`; `territories.view` («Просмотр зон»),
  `territories.manage` («Управление зонами», `implies: ['territories.view']`).
- События — `events/catalog.ts`: группа `territories: 'Территории'`;
  `territory.created` / `updated` / `deleted` / `restored`, `requiredPermission: 'territories.view'`, шаблоны
  `Создана зона {name}`, `Изменена зона {name}`, `Скрыта зона {name}`, `Восстановлена зона {name}`.
- Коды ошибок — `errors/codes.ts`, секция `// --- Зоны ---`:

| Код | Статус | Шаблон | Что ещё |
|---|---|---|---|
| `territory.nameTaken` | 409 | `Зона «{name}» уже есть` | `fieldErrors.name` |
| `territory.notFound` | 404 | `Зона не найдена` | |
| `territory.inUse` | 409 | `Зону «{name}» нельзя скрыть: в ней двери ({devices}) или она есть в группах доступа ({groups})` | `params.devices`, `params.groups` — имена через запятую; до шагов 131/137 списки всегда пустые, но проверка уже есть |

### 3. Модуль `modules/territories/`

| Метод | Путь | Право | Ответ |
|---|---|---|---|
| GET | `/territories` | `territories.view` | `TerritoryItem[]` — нескрытые, по имени (`localeCompare` не нужен — `ORDER BY name`) |
| GET | `/territories?deleted=true` | `territories.view` | только скрытые — для блока «Скрытые зоны» |
| GET | `/territories/:id` | `territories.view` | `TerritoryItem` (и скрытую) |
| POST | `/territories` | `territories.manage` | `TerritoryItem` |
| PUT | `/territories/:id` | `territories.manage` | `TerritoryItem`; скрытую менять нельзя → `territory.notFound` |
| DELETE | `/territories/:id` | `territories.manage` | 204 — **скрыть** |
| POST | `/territories/:id/restore` | `territories.manage` | `TerritoryItem`; имя занято нескрытой → `territory.nameTaken` |

- Query `deleted` — `z.enum(['true','false']).optional()` в схеме `listTerritoriesQuerySchema` (shared).
- Сервис — как `positions.service.ts`: транзакция через `withDomainEvents`, `AuditWriter.write` внутри,
  `P2002` → `territory.nameTaken` (ловить вокруг всей `withDomainEvents`, AGENTS.md, «Сервер»).
- Сохранение без изменений ничего не пишет.
- **Скрытие:** под блокировкой `ADVISORY_LOCKS.accessLayout` (добавь ключ в
  `common/database/advisory-locks.ts`: `accessLayout: 1_300_001`, комментарий «размещение дверей, зоны и состав групп
  — ADR-0026, п. 6»). Проверка «используется» — метод репозитория `findUsage(db, id)` → `{ devices: string[];
  groups: string[] }`; сейчас возвращает пустые списки (TODO-комментарий не нужен: шаги 131 и 137 допишут запросы — в
  их заданиях это сказано). Непусто → `territory.inUse`.
- `AuditWriter` (`modules/audit/audit.writer.ts`): `AuditTarget.territory?: { id: number; name: string }`,
  `AUDIT_ENTITY_TYPES.territory = 'territory'`; `entityType`/`entityId` — тернарник по `position` замени на
  функцию-выбор (`position` → …, `territory` → …), `entityId` у зоны — `String(id)`.
- `SYNC_RULES` (`devices/sync/sync-scope.ts`): все четыре `territory.*` → `'none'` с комментарием «зона без дверей
  терминалам ничего не меняет; используемую скрыть нельзя».
- Подключи модуль в `app.module.ts`.
- Метод репозитория `findNamesByIdsIncludingDeleted(db, ids: number[]): Map<number, { name; deleted }>` — понадобится
  журналу (шаг 134); сделай сейчас вместе с тестом.

### 4. Тесты

`territories.service.spec.ts` (интеграционный, `createIsolatedPrisma`) — каждое правило отдельным именованным тестом:

- «имя зоны уникально среди нескрытых»;
- «имя скрытой зоны можно занять новой»;
- «восстановление при занятом имени — territory.nameTaken»;
- «скрытая зона не попадает в список, но читается по id»;
- «сохранение без изменений не пишет событие»;
- «скрытие пишет territory.deleted с entityType territory и entityId номером»;
- «findNamesByIdsIncludingDeleted отдаёт скрытые с пометкой».

`territories.controller.e2e.spec.ts` (`createE2eApp`): без права → 403 на каждый маршрут; `GET /territories/abc` →
400; чтение с `territories.view`, изменения — с `territories.manage`.

Ожидаемые ошибки — только `expectRejects(() => …)` (AGENTS.md, «Тесты»).

## Ограничения

- Никакого дерева, `parentId`, сортировки вручную — зоны плоские (решение заказчика).
- Никаких связей с устройствами и группами — шаги 131 и 137.
- Экран — шаг 132.

## После

- `bun run test`, `bun run typecheck` — зелёные.
- Документация в том же коммите: `docs/modules/territories.md` (новый, по образцу `directories.md`: таблица API,
  правила); строка `territories` в таблице модулей [ARCHITECTURE.md](../../ARCHITECTURE.md) (рядом с `positions`…);
  `docs/DATA_MODEL.md` — таблица `territories` и частичный индекс имени.
- Отметить `[x]` на шаге 130 в [PROGRESS.md](../PROGRESS.md), заметка — в [progress-log.md](../progress-log.md).
- Коммит на русском с атрибуцией.
