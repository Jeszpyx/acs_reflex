# Шаг 141. Модуль отчётов и первый отчёт «Проходы за период»

**Этап:** 4, фаза Q · **Зависит от:** [140] · **Тип:** серверный + shared

## Цель

Каркас, на котором будут жить все отчёты: модель результата `ReportResult`, общие параметры, период в часовом поясе
сервера, ограничение нагрузки, право `reports.view`. Каркас проверяется настоящим отчётом — «Проходы за период».
После шага добавить отчёт = одно определение + тесты.

Прочитай: [ADR-0029](../../adr/0029-reports-result-and-effective-passages.md) целиком;
[PATTERNS](../../PATTERNS.md) — «Модуль сервера», «Ошибки», «Валидация», «Тексты интерфейса», «e2e-тест модуля».

## 1. Shared: `packages/shared/src/reports/`

### `result.ts` — модель результата (только типы, экспорт из `index.ts`)

```ts
export type ReportTone = 'default' | 'success' | 'warning' | 'danger' | 'muted';
export type ReportValueKind = 'text' | 'number' | 'duration' | 'time' | 'date' | 'datetime' | 'status';

export interface ReportColumn {
  readonly key: string;
  readonly title: string;
  readonly kind: ReportValueKind;
  readonly align?: 'left' | 'right' | 'center';
  /** Относительная ширина: колонка 2 вдвое шире колонки 1 (и на экране, и в PDF). */
  readonly weight: number;
}

/** Ссылка из ячейки — клиент строит переход; PDF и Telegram её не показывают. */
export type ReportLink =
  | { readonly kind: 'persona'; readonly personaId: string }
  | { readonly kind: 'journal'; readonly personaId?: string; readonly deviceId?: string; readonly from: string; readonly to: string };

export interface ReportCell {
  /** Готовый текст — одинаковый на экране, в PDF и в Telegram. Сервер форматирует сам. */
  readonly text: string;
  /** Сырое значение для сортировки и выравнивания: минуты, число, ISO-время. */
  readonly sort?: string | number | null;
  readonly tone?: ReportTone;
  /** Подсказка при наведении (экран) — например, «первый вход 09:07». */
  readonly hint?: string;
  readonly link?: ReportLink;
}

export interface ReportRow {
  readonly kind: 'data' | 'group' | 'total';
  /** У `group` — заголовок группы во всю ширину (например, подразделение). */
  readonly title?: string;
  readonly cells: Readonly<Record<string, ReportCell>>;
}

export interface ReportTableSection {
  readonly kind: 'table';
  readonly id: string;
  readonly title?: string;
  readonly columns: readonly ReportColumn[];
  readonly rows: readonly ReportRow[];
}

export type ReportSection = ReportTableSection;

export interface ReportKpi { readonly label: string; readonly value: string; readonly tone?: ReportTone }
export interface ReportNote { readonly tone: 'info' | 'warning'; readonly text: string }

export interface ReportResult {
  readonly reportType: ReportType;
  readonly title: string;
  /** Строки под заголовком: период, область («Подразделение: Склад и вложенные»). */
  readonly subtitle: readonly string[];
  readonly period: { readonly from: string; readonly to: string } | null; // ГГГГ-ММ-ДД, включительно
  readonly generatedAt: string; // ISO
  readonly orientation: 'portrait' | 'landscape';
  readonly kpis: readonly ReportKpi[];
  readonly sections: readonly ReportSection[];
  readonly notes: readonly ReportNote[];
  /** Данных больше лимита экрана — показана часть, в примечаниях сказано, как сузить. */
  readonly truncated: boolean;
  readonly rowCount: number;
}
```

`ReportSection` — объединение из одного вида намеренно: следующие виды (график — шаг 156) добавляются сюда.

### `catalog.ts` — какие отчёты есть

```ts
export const REPORT_CATALOG = {
  passages: { group: 'presence', permission: 'reports.view', fields: ['period', 'departments', 'personas', 'territories', 'devices'], maxPeriodDays: 93, orientation: 'landscape' },
} as const satisfies Record<string, ReportDefinitionMeta>;
export type ReportType = keyof typeof REPORT_CATALOG;
```

`ReportDefinitionMeta`: `group` (`presence` / `workTime` / `security` — разделы каталога на экране), `permission`,
`fields` (какие поля общей формы показывать), `maxPeriodDays`, `orientation`. Названия и описания — **не здесь**, а в
словаре (п. ниже): каталог — данные, тексты — словарь.

### `params.ts` — общая форма параметров

```ts
export const REPORT_PERIOD_KINDS = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'custom'] as const;
export const reportQuerySchema = z.object({
  period: z.enum(REPORT_PERIOD_KINDS).default('today'),
  from: dateOnlySchema.optional(),   // ГГГГ-ММ-ДД — найди общую схему даты в shared (персоны, срок доступа)
  to: dateOnlySchema.optional(),
  departments: listParam(entityIdSchema),      // listParam и entityIdSchema — из schemas/journal.ts / common.ts
  includeNested: booleanParam.default(true),   // '1'/'0' в адресе
  personas: listParam(entityIdSchema),
  territories: listParam(territoryIdParam),
  devices: listParam(entityIdSchema),
}).superRefine(/* custom ⇔ обе даты; from ≤ to; списки ≤ 100 id — fieldErrors по полю */);
```

Если `listParam`/`booleanParam` ещё не вынесены в общий файл — вынеси в `schemas/common.ts`, журнал переведи на
импорт оттуда (поведение журнала не меняется, его тесты — проверка).

### `period.ts` и время

- `shared/src/time/zoned.ts` — `zonedDayStart(date: 'ГГГГ-ММ-ДД', timeZone): Date` (момент полуночи этой даты в
  поясе) и `zonedDateString(instant: Date, timeZone): 'ГГГГ-ММ-ДД'`, через `Intl.DateTimeFormat` (смещение на нужный
  момент, с поправкой на переход времени). Без библиотек.
- `resolveReportPeriod(query, now: Date, timeZone): { from: string; to: string; fromInstant: Date; toInstant: Date }` —
  `to` включительно, `toInstant` — начало следующего дня (исключительно). Неделя — с понедельника.

### Тексты — `shared/src/messages/reports.ts`

`REPORT_MESSAGES`: названия и описания отчётов по `ReportType`, заголовки колонок, подписи показателей, примечания,
функции с подстановкой (`periodLine(from, to)`, `passagesCount(n)` со склонением). Сервер собирает `ReportResult`
**только** из этого словаря — русских строк в `modules/reports` нет (проверка кириллицы из AGENTS.md распространи
на `packages/server/src/modules/reports`).

## 2. Сервер: `packages/server/src/modules/reports/`

```
reports.module.ts
reports.controller.ts       по методу на отчёт: GET /reports/passages → service.run('passages', query, user)
reports.service.ts          период, раскрытие подразделений, лимиты, транзакция чтения, вызов определения
report-limiter.ts           семафор 1 + очередь 2
definitions/passages.report.ts
sql/effective-passages.sql.ts   (шаг 140)
```

- **Маршрут на отчёт**, а не `GET /reports/:type`: у каждого свой `@RequirePermissions(REPORT_CATALOG.x.permission)`,
  и матричный тест прав видит каждый отчёт отдельно.
- **Определение отчёта:**

  ```ts
  export interface ReportDefinition<T extends ReportType> {
    readonly type: T;
    run(ctx: ReportContext): Promise<ReportResult>;
  }
  export interface ReportContext {
    readonly tx: TransactionClient;          // только чтение
    readonly period: ResolvedReportPeriod;
    readonly scope: PassageScope;             // подразделения уже раскрыты, если includeNested
    readonly query: ReportQueryDto;
    readonly timeZone: string;
    readonly now: Date;
    readonly rowLimit: number;                // 10 000 для экрана (шаг 142 передаст 20 000 для PDF)
  }
  ```

- **Транзакция чтения** (`ReportsService.run`): `this.prisma.$transaction(async (tx) => { … }, { timeout: 35_000,
  maxWait: 5_000 })`, первыми запросами — `SET TRANSACTION READ ONLY` и `SET LOCAL statement_timeout = '30s'`.
  Отмена по таймауту (код Postgres `57014`) → `AppException('reports.timeout')`. Аудита нет — `withDomainEvents`
  не нужен (AGENTS.md разрешает прямой `$transaction` без `audit.write`).
- **Лимитер** (`ReportLimiter`): одновременно 1 отчёт, ждут ещё 2, третий ждущий — `reports.busy` (503). Возьми
  `Semaphore` из `modules/devices/runtime/semaphore.ts` как есть (перенос в `common/` — не в этом шаге). Unit-тест на
  лимитер.
- **Проверки до транзакции:** период длиннее `maxPeriodDays` → `reports.periodTooLong` (400, `fieldErrors.period`);
  `custom` без дат — уже отбила схема.
- **Часовой пояс** — `Intl.DateTimeFormat().resolvedOptions().timeZone` (как `SystemService`), через провайдер-токен
  `REPORT_TIME_ZONE`: тесты подставляют `'Europe/Moscow'` и не зависят от машины.

### Отчёт «Проходы за период» (`passages`)

- Строки: `effectivePassagesSql(scope)` + `ORDER BY occurred_at, id`, `LIMIT rowLimit + 1` (лишняя строка = признак
  `truncated`).
- Колонки: «Дата и время» (`datetime`, вес 2), «Сотрудник» (3, ссылка на карточку), «Подразделение» (3, на момент
  прохода — текущее имя или снимок, как в журнале), «Дверь» (2), «Направление» (3, «Снаружи → Офис»; нет — «—»),
  «Итог» (2: `confirmed` → «Прошёл, дверь открыта», иначе «—»).
- Имена — одним запросом на вид, теми же методами репозиториев, что берёт `JournalService` (сотрудники включая
  удалённых, зоны включая скрытые — с пометкой «скрыта»).
- Показатели: проходов, сотрудников, дверей.
- Примечания: есть строки без направления → «У части проходов направление не записано (дверь не была размещена)»;
  `truncated` → «Показаны первые 10 000 проходов — сузьте период или область».
- Ячейка «Дата и время» — ссылка `journal` на этот момент (±1 мин) и сотрудника.

## 3. Права и ошибки

- `shared/src/permissions/catalog.ts`: группа `reports: 'Отчёты'`, право `'reports.view': 'Просмотр отчётов'`.
- `shared/src/errors/codes.ts`: `reports.busy`, `reports.timeout`, `reports.periodTooLong`, `reports.tooLarge`
  (последний — шаг 142, но код заводится здесь вместе с лимитом строк, если понадобится раньше). Тексты — по-русски,
  с подсказкой, что делать: «Сервер формирует другой отчёт. Повторите через минуту».

## Тесты

- `shared`: `zoned.spec.ts` — полночь в `Europe/Moscow`, `Asia/Vladivostok`, `Europe/Berlin` в дни перехода времени;
  `period.spec.ts` — каждый вид периода, неделя с понедельника, `lastMonth` в январе.
- `reports.passages.e2e.spec.ts` (`createE2eApp`):
  - «без reports.view — 403»;
  - «строки и показатели совпадают с проходами периода» (с `abandoned`, который не попадает);
  - «период длиннее 93 дней — 400 с fieldErrors.period»;
  - «удалённый сотрудник — с именем и пометкой, скрытая зона — с пометкой»;
  - «лимит строк: лишняя строка даёт truncated и примечание» (подмени `rowLimit` через провайдер или маленький
    лимит в тестовой конфигурации);
  - «ограниченный режим лицензии — отчёт открывается» (образец перевода в ограниченный режим — в
    `access.matrix.e2e.spec.ts`).
- `report-limiter.spec.ts` — «второй ждёт, четвёртый получает reports.busy».

## Готово, когда

- `bun run test`, `bun run typecheck`, проверка кириллицы (клиент и `modules/reports`) — зелёные/пусто.
- `access.matrix.e2e.spec.ts` проходит без правки закрытых списков (маршрут — обычный `@RequirePermissions`).

## Ограничения

- Только сервер: UI — шаг 144, PDF — 142.
- Кэша результатов на сервере нет (ADR-0029, п. 7).

## После

- `docs/modules/reports.md` — структура модуля, API, лимиты, как добавить отчёт (чек-лист: каталог → словарь →
  определение → маршрут → тесты); `docs/ARCHITECTURE.md` — строка модуля и стрелки `reports → departments, personas,
  territories, devices`; `docs/modules/auth-permissions.md` — новое право.
- `[x]` в PROGRESS, заметка, коммит.
