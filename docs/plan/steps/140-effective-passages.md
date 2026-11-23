# Шаг 140. «Состоявшийся проход» — единый SQL-фрагмент

**Этап:** 4, фаза Q · **Зависит от:** [139] · **Тип:** серверный, без API и UI

## Цель

Одна функция отвечает на вопрос «какие проходы сотрудников состоялись за период» — `effectivePassagesSql`. На ней
стоят все отчёты этапа (присутствие, табель, опоздания, нарушения) и Telegram. Свой `WHERE major = … AND minor = …`
в отчёте после этого шага — ошибка ревью.

Прочитай: [ADR-0029](../../adr/0029-reports-result-and-effective-passages.md), п. 3;
[ADR-0024](../../adr/0024-passage-confirmation-door-sensor.md), п. 4, 7; образец единой точки —
[шаг 136](136-effective-grants.md) и `modules/access-groups/effective-grants.sql.ts`.

## Контекст

- Строка терминала — `events.type IS NULL`; сотрудник — `persona_id` (включая мягко удалённых — это история).
- Категория «доступ разрешён» — коды `PASSAGE_CODES` из `shared/src/events/access-catalog.ts`.
- Итог датчика — отдельная таблица `passage_outcomes` по ключу `(occurred_at, device_id, serial_no)`;
  `abandoned` — человек не прошёл. Строки без итога — устройство «по предъявлению», ждущий доступ или доступ старше
  7 дней без решения (ADR-0024, п. 6): все они **считаются состоявшимися**.
- Кнопка выхода (`EXIT_BUTTON_PRESSED_CODE`) не проход сотрудника: у неё `persona_id IS NULL`.
- `events` партиционирована по `occurred_at`: условие периода обязано стоять прямо на `e.occurred_at`, иначе
  Postgres читает все партиции.

## Что сделать

1. **`packages/server/src/modules/reports/sql/effective-passages.sql.ts`** — чистая функция без DI:

   ```ts
   export interface PassageScope {
     /** [from, to) — UTC-моменты; границы дня считает вызывающий (часовой пояс сервера). */
     readonly from: Date;
     readonly to: Date;
     readonly personaIds?: readonly string[];
     /** Уже раскрытые с поддеревьями (`DepartmentsRepository.findSubtreeIdsMany`). Подразделение — на момент прохода. */
     readonly departmentIds?: readonly string[];
     /** Зона — откуда ИЛИ куда. */
     readonly territoryIds?: readonly number[];
     readonly deviceIds?: readonly string[];
   }

   /**
    * Passages that took place (ADR-0029, п. 3): a terminal row with a persona,
    * a «passage» code of the catalog, and no `abandoned` outcome of the door
    * sensor. A subquery for the callers' own WITH/FROM — never filter passage
    * codes anywhere else. Columns: occurred_at, id, device_id, serial_no,
    * persona_id, department_id, from_territory_id, to_territory_id, major, minor,
    * outcome ('confirmed' | NULL).
    */
   export function effectivePassagesSql(scope: PassageScope): Prisma.Sql
   ```

   - Коды — `Prisma.join(PASSAGE_CODES.map(({ major, minor }) => Prisma.sql\`(${major}, ${minor})\`))` в условии
     `(e.major, e.minor) IN (…)`. Список строится один раз при загрузке модуля (константа рядом с функцией).
   - `LEFT JOIN passage_outcomes o ON o.occurred_at = e.occurred_at AND o.device_id = e.device_id AND
     o.serial_no = e.serial_no` и `WHERE o.outcome IS DISTINCT FROM 'abandoned'`; наружу — `o.outcome AS outcome`.
   - Пустой список в `scope` (`[]`) — «ничего не подходит» (`AND FALSE`), `undefined` — без ограничения. Это разные
     вещи: отчёт по подразделению без сотрудников обязан быть пустым, а не «по всем».
   - Параметры — с явными приведениями (`::uuid[]`, `::int[]`), как в `effectiveGrantsSql`.
   - Сортировки внутри нет — её задаёт вызывающий.

2. **Ничего больше не переводи** на этот фрагмент: потребители появятся в шагах 141, 145, 154–156, 164.

3. **`docs/modules/reports.md`** — новый файл модуля (по образцу `docs/modules/territories.md`): пока только раздел
   «Состоявшийся проход» — правило, колонки фрагмента, запрет своего фильтра по кодам. Шаг 141 допишет остальное.

## Тесты

`effective-passages.integration.spec.ts` рядом с файлом, своя схема (`createIsolatedPrisma`). Строки журнала —
прямым `prisma.event.createMany` (как в `testing/terminal-events.ts`), итоги — `prisma.passageOutcome.create`.
Тесты по имени:

- «доступ без итога засчитывается»;
- «доступ с итогом confirmed засчитывается, outcome = confirmed»;
- «доступ с итогом abandoned не засчитывается»;
- «отказ, кнопка выхода, тревога двери — не проходы»;
- «доступ без сотрудника (неизвестное лицо) — не проход»;
- «записи аудита не попадают» (строка с `type`, но с тем же `persona_id`);
- «границы периода: from включительно, to исключительно»;
- «сужение по сотруднику, подразделению, двери»;
- «сужение по зоне — и откуда, и куда»;
- «пустой список в области — пустой результат, undefined — без ограничения».

## Готово, когда

- `bun run test`, `bun run typecheck` — зелёные.
- `grep -rn "PASSAGE_CODES" packages/server/src --include=*.ts | grep -v "\.spec\.ts"` — новое вхождение только в
  `effective-passages.sql.ts` (старые — в приёме событий и журнале, их не трогать).

## Ограничения

- Без миграций и индексов: нужный индекс по `persona_id` уже есть (частичный, `ADR-0023`).
- Не VIEW и не функция БД (AGENTS.md, «Устройства», п. 8).

## После

- `[x]` в PROGRESS, заметка в progress-log, коммит.
