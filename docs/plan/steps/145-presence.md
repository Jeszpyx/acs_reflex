# Шаг 145. Кто на объекте и эвакуационный список (сервер)

**Этап:** 4, фаза Q · **Зависит от:** [143] · **Тип:** серверный

## Цель

Сервер отвечает «кто сейчас внутри и в какой зоне» — одним SQL-фрагментом `presenceSql`. На нём: живое табло
(`GET /presence`), отчёт «Кто на объекте» и эвакуационный список (PDF шага 143).

Прочитай: [ADR-0029](../../adr/0029-reports-result-and-effective-passages.md), п. 4;
[ADR-0025](../../adr/0025-territories-and-door-placement.md) (направления, кнопка выхода);
[stage3, «Дальше: отчёты»](../stage3-territories.md#дальше-отчёты-заметки-не-шаги).

## 1. Активные сотрудники — только из репозитория

Мягко удалённые фильтрует только `PersonasRepository` (AGENTS.md, «База данных»). Сырому SQL отчётов нужен список
активных сотрудников — добавь в `personas.repository.ts` экспортируемую чистую функцию

```ts
/** Active (not soft-deleted) personas — the only place the deleted filter is written for raw SQL. */
export function activePersonasSql(): Prisma.Sql  // SELECT id, department_id, last_name, first_name, middle_name FROM personas WHERE deleted_at IS NULL
```

(колонки ФИО — по фактическим именам в схеме). Отчёты берут сотрудников только через неё.

## 2. `modules/reports/sql/presence.sql.ts`

```ts
export const PRESENCE_LOOKBACK_DAYS = 14;
export interface PresenceScope {
  readonly now: Date;
  readonly departmentIds?: readonly string[];   // текущее подразделение сотрудника, уже раскрытое
  readonly territoryIds?: readonly number[];    // показывать только эти зоны
}
/** Columns: persona_id, department_id, territory_id, since (occurred_at), device_id. Only people inside a zone. */
export function presenceSql(scope: PresenceScope): Prisma.Sql
```

Тело:

```sql
SELECT p.id AS persona_id, p.department_id, last.to_territory_id AS territory_id, last.occurred_at AS since, last.device_id
FROM (<activePersonasSql>) p
JOIN (
  SELECT DISTINCT ON (persona_id) persona_id, occurred_at, device_id, to_territory_id
  FROM (<effectivePassagesSql({ from: now − 14 дней, to: now + 5 мин })>) e
  WHERE NOT (e.from_territory_id IS NULL AND e.to_territory_id IS NULL)   -- проход без направления не меняет «где»
  ORDER BY persona_id, occurred_at DESC, id DESC
) last ON last.persona_id = p.id
WHERE last.to_territory_id IS NOT NULL
  [AND p.department_id = ANY(...)] [AND last.to_territory_id = ANY(...)]
```

- `now + 5 мин` — часы терминала могут убегать вперёд на секунды (шаг 97), проход «из будущего» не должен теряться.
- Проход без направления (дверь не размещена, строки до шага 134) **пропускается**, а не обнуляет положение.
- Замер скорости — шаг 157. Если там окажется медленно, вариант — `LATERAL` по индексу `persona_id`; на этом шаге —
  `DISTINCT ON` (проще, читается).

## 3. Снимок для табло — `GET /presence`

`PresenceService.snapshot(query)` в модуле `reports`, право `reports.view`. Ответ (`shared/src/reports/presence.ts`):

```ts
export interface PresenceSnapshot {
  readonly generatedAt: string;
  readonly zones: readonly { territoryId: number; name: string; deleted: boolean; count: number }[];
  readonly people: readonly {
    personaId: string; name: string; departmentId: string; departmentName: string;
    territoryId: number; since: string; deviceName: string | null; overDay: boolean;
  }[];
  /** Двери, где выход только кнопкой: люди, вышедшие через них, числятся внутри (ADR-0025). */
  readonly exitButtonOnlyDoors: readonly { deviceId: string; name: string }[];
}
```

- `overDay` — `since` старше 24 ч.
- `exitButtonOnlyDoors` — размещённые устройства, у которых `button_direction = 'out'`, а терминал наружу не выпускает
  (`terminal_direction IS DISTINCT FROM 'out'`); одним запросом к `devices` через `DevicesRepository`.
- Параметры: `departments`, `includeNested`, `territories` (те же `listParam`). Без периода.
- Идёт **мимо лимитера отчётов** (это быстрый запрос табло, его зовут часто), но в транзакции `READ ONLY` с
  `statement_timeout = '5s'`.
- `GET /presence/summary` — только `zones` и общее число (для плашки на главной), то же право.

## 4. Отчёты `presence` и `evacuation`

Строки каталога (shared): `group: 'presence'`, `permission: 'reports.view'`, `fields: ['departments', 'territories']`,
без периода (`maxPeriodDays: 0`, `period` в результате — `null`).

- **«Кто на объекте»** (`presence`, книжная): разделы по зонам — строка `group` «Офис — 42 чел.», колонки: Сотрудник,
  Подразделение, С какого времени (`datetime`; `overDay` → тон `warning`, подсказка «на объекте дольше суток»), Дверь.
  Показатели: всего внутри, зон, дольше суток. Примечание о дверях `exitButtonOnlyDoors`, если есть.
- **«Эвакуационный список»** (`evacuation`, книжная): те же группы, колонки «№», Сотрудник, Подразделение, «С»,
  «Отметка» (пустая колонка для галочки ручкой). Подзаголовок: «Сформирован 13.10.2026 в 14:05 — проходы после этого
  времени не учтены». Сортировка внутри зоны — по ФИО.
- Оба — через общий `ReportsService` (лимитер, `READ ONLY`); PDF — `POST /reports/evacuation/pdf` и
  `POST /reports/presence/pdf` (шаг 143 уже даёт механизм и `@AllowInRestrictedMode`).

## Тесты

`presence.integration.spec.ts` (своя схема), по имени:

- «вход в зону — человек внутри этой зоны»;
- «выход наружу — человека нет»;
- «переход Офис → Склад — внутри Склада»;
- «отказ от прохода (abandoned) не меняет положение»;
- «нажатие кнопки выхода не выводит человека»;
- «проход без направления не обнуляет положение»;
- «последний проход старше 14 дней — человека нет»;
- «удалённый сотрудник не показывается»;
- «фильтр по подразделению — текущему, с вложенными»;
- «фильтр по зонам».

`presence.e2e.spec.ts`: «без reports.view — 403»; «снимок: зоны со счётчиками, люди, overDay»; «двери с выходом только
по кнопке»; «эвакуационный PDF выгружается в ограниченном режиме».

## Ограничения

- Никакой таблицы «где сейчас» и никакого кэша положения в БД (ADR-0029, п. 4).
- Не менять приём событий.

## После

- `docs/modules/reports.md` — «Присутствие» (правило, API, ограничения); `docs/DATA_FLOW.md` — абзац «Проход →
  кто где» после §3.
- `[x]` в PROGRESS, заметка, коммит.
