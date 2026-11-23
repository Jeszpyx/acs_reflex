# Шаг 134. Направление в событиях (сервер)

**Этап:** 3, фаза P · **Зависит от:** [131] · **Тип:** серверный

## Цель

Каждая строка прохода, отказа и нажатия кнопки получает при приёме «откуда — куда» по размещению двери. Журнал
отдаёт направление с именами зон и фильтрует по зоне. Удаление устройства, скрытие зоны, удаление сотрудника
направление не стирают.

Прочитай: [ADR-0025](../../adr/0025-territories-and-door-placement.md), п. 5–9; [ADR-0023](../../adr/0023-unified-events-journal.md);
[ADR-0008](../../adr/0008-events-partitioning.md) — **до** `migrate dev`.

## Контекст

- Приём: `modules/devices/events/device-events.ts`, метод `commit` → транзакция → `toRows(tx, device, stored)` →
  `DeviceEventsRepository.insertEvents` (`createMany({ skipDuplicates: true })`).
- Журнал: `modules/journal/journal.service.ts` (`toEntries` — имена одним запросом на вид), `journal.repository.ts`
  (`findPage`), схема запроса и ответа — `shared/src/schemas/journal.ts`.
- `events` — партиционированная таблица без FK, только INSERT (запрет №4). Индексов **не добавлять** (ADR-0025, п. 9).

## Что сделать

### 1. Колонки `events`

`schema.prisma`, `model Event`, в блоке «Событие терминала»:

```prisma
  /// Откуда и куда прошёл (ADR-0025, п. 5): номера зон по размещению двери на момент
  /// приёма. NULL у одного — снаружи; оба NULL — направления нет. Без FK, как всё здесь.
  fromTerritoryId Int? @map("from_territory_id")
  toTerritoryId   Int? @map("to_territory_id")
```

`bunx --bun prisma migrate dev --create-only --name event_movement`. Проверь сгенерированный SQL: только
`ALTER TABLE "events" ADD COLUMN …` (без значения по умолчанию — это запись в каталог, а не переписывание таблицы).
Если Prisma добавила что-то про партиции или индексы — убери (ADR-0008). Допиши:

```sql
-- Направление — только у строк терминала; откуда ≠ куда.
ALTER TABLE "events" ADD CONSTRAINT "events_movement" CHECK (
  ("type" IS NULL OR ("from_territory_id" IS NULL AND "to_territory_id" IS NULL))
  AND (("from_territory_id" IS NULL AND "to_territory_id" IS NULL) OR "from_territory_id" IS DISTINCT FROM "to_territory_id")
);
```

CHECK на родителе Postgres проверяет все партиции — один проход по таблице при обновлении. Замерь `migrate dev` на
dev-базе с данными и запиши время в progress-log.

### 2. Чистая функция `shared/src/territories/movement.ts`

```ts
export interface PlacementForMovement {
  territoryId: number | null;
  outerTerritoryId: number | null;
  terminalDirection: PlacementDirection | null;
  buttonDirection: PlacementDirection | null;
}
export interface Movement { from: number | null; to: number | null }

/** null — у события нет направления. */
export function eventMovement(major: number, minor: number, placement: PlacementForMovement | null): Movement | null
```

- нет зоны двери → `null`;
- `describeAccessEvent(major, minor).category` `passage` или `denied` → направление терминала;
- `major === 0x5 && minor === 0x17` → направление кнопки. Заведи в `access-catalog.ts` константу
  `EXIT_BUTTON_PRESSED_CODE = { major: 0x5, minor: 0x17 }` и используй её же в `DOOR_UNLOCK_CAUSE_CODES`;
- всё остальное, в том числе `0x5/0x18` («отпущена»), `0x5/0x82`, `0x3/0x400`, двери, тревоги → `null`;
- направление `null` → `null`; `in` → `{ from: outer, to: zone }`; `out` → `{ from: zone, to: outer }`.

`movement.spec.ts` — **таблица случаев** (`it.each`), минимум: доступ при `in` и `out`; отказ; кнопка `in`/`out`;
`0x18` → null; `0x82` → null; удалённое открытие → null; «дверь открыта» → null; не размещено → null; терминал «не
учитывать» → null; вторая сторона снаружи → `from: null`; вторая сторона — зона → оба номера.

### 3. Приём

- `DeviceEventsRepository.findPlacement(db, deviceId): Promise<PlacementForMovement | null>` — `select` четырёх
  колонок одной строки `devices`.
- `toRows`: **один** вызов `findPlacement(tx, device.id)` на страницу (внутри уже открытой транзакции страницы — это
  чтение БД, правило «внутри транзакции только БД» соблюдено), затем `eventMovement` на каждую строку;
  `TerminalEventRow` получает `fromTerritoryId`, `toTerritoryId`.
- Комментарий у вызова: «размещение на момент приёма, не события: истории нет (ADR-0025, п. 6)».

### 4. Журнал

- `shared/src/schemas/journal.ts`:
  - `AccessJournalEntry.movement: { from: TerritoryRef | null; to: TerritoryRef | null } | null`;
  - `journalQuerySchema.territories` — список номеров:
    `listParam(z.string().regex(/^\d{1,9}$/, 'Некорректный идентификатор').transform(Number))`;
  - в комментарий схемы: «`territories` — только события терминала, где зона — откуда или куда; записи аудита при
    этом фильтре не выводятся».
- `JournalService.getPage`: при `query.territories` — `audit: null` в `selectKinds` (у записи аудита нет «где») и
  `territoryIds` в `JournalFilter`.
- `JournalRepository.findPage`: `if (filter.territoryIds) and.push({ OR: [{ fromTerritoryId: { in } }, { toTerritoryId: { in } }] })`;
  пустой список → `[]`, как у других фильтров.
- `JournalService.toEntries`: номера зон всех строк страницы → **один** вызов
  `TerritoriesRepository.findNamesByIdsIncludingDeleted` (шаг 130) в том же `Promise.all`; `JournalModule`
  импортирует `TerritoriesModule` (экспортирует репозиторий). У строки без направления `movement: null`. Номер, которого
  нет в таблице (не должно быть — зоны не удаляются), — `{ id, name: '#<id>', deleted: true }`, без падения.
- Фотоконтроль: ответ `GET /photo-control/devices/:id/latest` тоже получает `movement` (тот же тип) — окну охраны
  видно «Снаружи → Офис». Имена — тем же методом репозитория.

### 5. Тесты

Интеграционные и e2e (фейковый терминал — `startFakeIsapiDevice`, как в `device-events.e2e.spec.ts`), каждое правило —
отдельный именованный тест:

- «проход пишет откуда-куда по размещению двери»;
- «нажатие кнопки пишет направление кнопки, отпускание — нет»;
- «событие двери и удалённое открытие направления не получают»;
- «смена размещения не меняет уже записанные строки»;
- «проходы удалённого устройства сохраняют направление в журнале» — разместить, принять проход, удалить устройство
  (`?notCleared=true` или как требует удаление), журнал: `deviceDeleted: true`, `movement` с именами;
- «скрытая зона в журнале — с пометкой deleted»;
- «фильтр по зоне берёт и откуда, и куда, и не берёт записи аудита»;
- «CHECK: запись аудита с зоной отвергается БД» — прямой `prisma.event.create` → `expectRejects`;
- «CHECK: откуда равно куда отвергается БД».

Читая события терминала в тесте, фильтруй `type: null` (AGENTS.md, «База данных»).

### 6. Замер — `modules/journal/journal-territory.load.spec.ts`

Отдельный этап `test:load`. Своя схема (`createIsolatedPrisma`), партиции — `EventsPartitionService.ensurePartitionsFor`.
Данные — одним `INSERT … SELECT generate_series(…)` (не построчно): 31 день × 50 000 строк терминала, зон 20, «редкая»
зона — 0,5 % строк. Пороги:

- первая страница за последние сутки с фильтром по частой зоне — < 50 мс;
- первая страница за 31 день по редкой зоне — < 500 мс.

Не уложился — **не добавляй индекс сам**: запиши замер в progress-log и в «Открытые хвосты» PROGRESS; решение об
индексе (ADR-0025, п. 9) — за автором плана.

## Ограничения

- Индексов на `events` не добавлять. `UPDATE`/`DELETE` по `events` — запрещены (запрет №4).
- Старые строки не заполнять — направления у них нет.
- Клиент — шаг 135; здесь только тип ответа меняется (typecheck клиента должен остаться зелёным).

## После

- `bun run test`, `bun run test:load` (новый файл — по одному), `bun run typecheck`.
- Документация: `docs/modules/journal-sse.md` (поле `movement`, фильтр `territories`), `docs/DATA_MODEL.md` (колонки
  и CHECK `events`), `docs/DATA_FLOW.md` (приём: размещение читается в транзакции страницы),
  `docs/modules/photo-control.md`.
- `[x]` в PROGRESS, заметка с замерами, коммит.
