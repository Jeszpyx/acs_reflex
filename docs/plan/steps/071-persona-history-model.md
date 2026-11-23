# Шаг 71. История изменений: модель PersonaChange и чтение

**Фаза:** H · **Зависит от:** [70] · **Тип:** серверный (миграция) + shared

## Цель

Завести таблицу, в которой у каждого сотрудника копится история: кто, когда и что изменил. Например: «Группа доступа: Общая → Ночная смена», «выдана карта 0012345678». Дать API, чтобы её прочитать.

На этом шаге историю пишут только тесты. Подключение к операциям — шаги 72–73, лента в карточке — шаг 74.

## Контекст

**Зачем история, если есть журнал событий.** Журнал (`events`, шаги 33–43) для этого не подходит по трём причинам:

1. В журнале лежит только готовая строка: «Изменён сотрудник Иванов Иван». Что именно изменилось, из неё не узнать.
2. Массовая операция пишет в журнал **одно** событие на всю операцию (шаг 35, `affectedCount`). А сценарий приёмки №5 требует историю **у каждого** затронутого сотрудника.
3. Журнал ротируется через год ([ADR-0008](../../adr/0008-events-partitioning.md), `EVENTS_RETENTION_DAYS`). История живёт, пока жив сотрудник.

Журнал отвечает на вопрос «что происходило в системе», история — «что происходило с этим человеком». Писать нужно и туда, и туда.

**Почему «широкая» таблица.** Хранить историю строками «поле — было — стало» (`persona_change_fields(field, old, new)`) нельзя. Это EAV, и для журнала он уже отвергнут: [README, «События»](../README.md#события) — «тот же JSON, только переодетый». Поэтому у каждого поля своя пара колонок «было/стало». Пара заполнена только у изменённых полей. Если обе колонки `NULL`, поле не менялось: смена «пусто → пусто» изменением не бывает. Решение записано в [README, «История изменений»](../README.md#история-изменений).

**Что уже есть:**

- право `personas.history` («Просмотр истории изменений», включает `personas.view`) — в [каталоге прав](../../../packages/shared/src/permissions/catalog.ts);
- типы событий сотрудника `persona.*` — в [каталоге событий](../../../packages/shared/src/events/catalog.ts). Тип записи истории — это тип события, и заголовок записи берётся оттуда же;
- `AuditActor` — в [`audit.writer.ts`](../../../packages/server/src/modules/audit/audit.writer.ts);
- `toDbDate` / `fromDbDate` — в [`date-only.ts`](../../../packages/server/src/common/time/date-only.ts).

**Запрет №6: пин-код не попадает в историю ни в каком виде.** В записи о пине есть только факт («установлен», «сброшен»). Здесь это закрепит ограничение БД, на шаге 73 — тест.

## Что сделать

### 1. Shared

Новый файл `shared/src/schemas/persona-history.ts`, экспорт — из `shared/src/index.ts`:

```ts
/** Поля сотрудника, изменения которых попадают в историю. Порядок — порядок показа в ленте. */
export const PERSONA_HISTORY_FIELDS = [
  'lastName', 'firstName', 'middleName', 'personnelNumber',
  'department', 'position', 'accessGroup',
  'phone', 'note', 'validFrom', 'validUntil',
] as const;
export type PersonaHistoryField = (typeof PERSONA_HISTORY_FIELDS)[number];

/** Поля-даты: значения 'ГГГГ-ММ-ДД', клиент показывает их через formatDateOnly. */
export const PERSONA_HISTORY_DATE_FIELDS = ['validFrom', 'validUntil'] as const satisfies readonly PersonaHistoryField[];

/** Тип записи истории — тип события сотрудника; заголовок записи берётся из EVENT_CATALOG. */
export type PersonaHistoryType = Extract<EventType, `persona.${string}`>;

/**
 * Одно изменённое поле. Значения — снимки на момент изменения:
 * подразделение — путь «Завод / Цех 1 / Склад», должность и группа — имя,
 * даты — 'ГГГГ-ММ-ДД'. null — поле было (стало) пустым.
 */
export interface PersonaFieldChange {
  field: PersonaHistoryField;
  before: string | null;
  after: string | null;
}

export interface PersonaHistoryEntry {
  /** Строкой: в БД это BIGINT, а JSON не умеет BigInt. */
  id: string;
  occurredAt: string;
  type: PersonaHistoryType;
  /** EVENT_CATALOG[type].title — «Изменение сотрудника», «Отзыв карты». */
  title: string;
  actorUserId: string | null;
  actorNameSnapshot: string | null;
  actorLoginSnapshot: string | null;
  /** Номер карты или автономер (как ввёл оператор). У пин-кода и фото — всегда null. */
  identifierValue: string | null;
  changes: PersonaFieldChange[];
}

export const PERSONA_HISTORY_PAGE_SIZE = 20;

export interface PersonaHistoryPage {
  items: PersonaHistoryEntry[];
  /** Курсор следующей страницы — id последней записи; null — дальше записей нет. */
  nextCursor: string | null;
}

/** `?cursor=` — id записи: только цифры, не длиннее 19 знаков (предел BIGINT). */
export const personaHistoryQuerySchema = z.object({
  cursor: z.string().regex(/^\d{1,19}$/, 'Некорректный курсор').optional(),
});
```

### 2. Модель

В `schema.prisma` после `PersonaPhoto`:

```prisma
/// История изменений сотрудника: кто, когда и что изменил (фаза H).
///
/// Отдельно от журнала events: там только готовая строка summary; массовая
/// операция пишет в журнал одно событие на всех, а история нужна у каждого
/// (сценарий приёмки №5); журнал ротируется (ADR-0008), история — нет.
///
/// Широкая таблица с парой «было/стало» на каждое поле, а не строки
/// (поле, значение): такой вариант — тот же EAV, отвергнутый для events
/// (README, «События»). Пара заполнена только у изменённых полей.
///
/// Неизменяема: из кода приложения — только INSERT (как events, запрет №4).
/// Пин-код сюда не попадает ни в каком виде (запрет №6) — это держит CHECK.
model PersonaChange {
  /// Последовательность, а не UUID. Записи одной транзакции (удаление =
  /// отзыв карт + удаление) получают одинаковое occurredAt: now() в Postgres —
  /// время начала транзакции. Порядок между ними задаёт только растущий id.
  /// Он же — курсор ленты.
  id BigInt @id @default(autoincrement())

  personaId String  @map("persona_id") @db.Uuid
  /// Cascade: история — часть записи сотрудника. Физически приложение
  /// сотрудников не удаляет (мягкое удаление); каскад — для тестов и обслуживания.
  persona   Persona @relation(fields: [personaId], references: [id], onDelete: Cascade)

  occurredAt DateTime @default(now()) @map("occurred_at")

  /// Тип события сотрудника из каталога (persona.updated, persona.cardRevoked…).
  /// Строка, не enum и без CHECK: как и events.type, каталог пополняется без миграции.
  type String

  /// Кто изменил — как в events: SetNull + снимки, удаление оператора историю не стирает.
  actorUserId        String? @map("actor_user_id") @db.Uuid
  actor              User?   @relation("PersonaChangeActor", fields: [actorUserId], references: [id], onDelete: SetNull)
  actorNameSnapshot  String? @map("actor_name_snapshot")
  actorLoginSnapshot String? @map("actor_login_snapshot")

  /// Номер карты / автономер в исходной форме — у событий идентификаторов.
  /// У пин-кода — NULL всегда (CHECK в миграции), у фото — NULL.
  identifierValue String? @map("identifier_value")

  lastNameBefore        String? @map("last_name_before")
  lastNameAfter         String? @map("last_name_after")
  firstNameBefore       String? @map("first_name_before")
  firstNameAfter        String? @map("first_name_after")
  middleNameBefore      String? @map("middle_name_before")
  middleNameAfter       String? @map("middle_name_after")
  personnelNumberBefore String? @map("personnel_number_before")
  personnelNumberAfter  String? @map("personnel_number_after")

  /// Путь от корня «Завод / Цех 1 / Склад», а не имя: имена подразделений
  /// уникальны только среди соседей, и одно «Склад» без пути неоднозначно.
  departmentBefore  String? @map("department_before")
  departmentAfter   String? @map("department_after")
  /// Имена на момент изменения, а не id: переименование или удаление
  /// справочника не должно переписывать прошлое.
  positionBefore    String? @map("position_before")
  positionAfter     String? @map("position_after")
  accessGroupBefore String? @map("access_group_before")
  accessGroupAfter  String? @map("access_group_after")

  phoneBefore String? @map("phone_before")
  phoneAfter  String? @map("phone_after")
  noteBefore  String? @map("note_before")
  noteAfter   String? @map("note_after")

  /// @db.Date — как у Persona: у срока доступа нет часового пояса.
  validFromBefore  DateTime? @map("valid_from_before") @db.Date
  validFromAfter   DateTime? @map("valid_from_after") @db.Date
  validUntilBefore DateTime? @map("valid_until_before") @db.Date
  validUntilAfter  DateTime? @map("valid_until_after") @db.Date

  /// Лента сотрудника: новые сверху, курсор — id.
  @@index([personaId, id(sort: Desc)])
  @@map("persona_changes")
}
```

- Обратные связи: `changes PersonaChange[]` в `Persona`; `personaChanges PersonaChange[] @relation("PersonaChangeActor")` в `User`.
- Индекса по `actorUserId` нет **намеренно**. Каждый индекс — лишняя запись на SD при каждой вставке, а он нужен только при удалении оператора, которое случается редко (операторов 1–7). Без индекса `SET NULL` при удалении оператора просто прочитает таблицу целиком.

### 3. Миграция

```bash
cd packages/server
bunx --bun prisma migrate status                        # до начала — без дрейфа
bunx --bun prisma migrate dev --create-only --name persona_changes
```

Открой SQL и **до применения** проверь: в нём `CREATE TABLE "persona_changes"`, индекс и два FK. Таблицу `events` миграция не трогает. Если в SQL есть что-то про `events` или партиции `events_YYYY_MM` — **остановись и сообщи**, не применяй ([ADR-0008](../../adr/0008-events-partitioning.md)).

Допиши в конец:

```sql
-- Пин-код не попадает в историю ни в каком виде (запрет №6 в AGENTS.md):
-- у записей о пине значения нет и быть не может.
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_pin_without_value"
  CHECK ("type" NOT IN ('persona.pinSet', 'persona.pinCleared') OR "identifier_value" IS NULL);

-- Запись о карте или автономере без номера бесполезна: по ней не понять, что выдали.
ALTER TABLE "persona_changes" ADD CONSTRAINT "persona_changes_identifier_has_value"
  CHECK ("type" NOT IN ('persona.cardAssigned', 'persona.cardRevoked', 'persona.plateAssigned', 'persona.plateRevoked')
         OR "identifier_value" IS NOT NULL);
```

Затем `bunx --bun prisma migrate dev` и `migrate status`. Если `migrate dev` предложит `reset` — откажись и остановись (шаг 57, п. 5).

Истории у сотрудников, заведённых до этого шага, нет. Заполнять её задним числом не нужно: из журнала она не восстанавливается, в нём нет «было/стало».

### 4. Соответствие полей колонкам

`modules/personas/history/persona-history.columns.ts` — **одна** таблица соответствия, её используют и запись, и чтение:

```ts
/** Поле истории → пара колонок PersonaChange («было», «стало»). */
export const HISTORY_COLUMNS = {
  lastName: ['lastNameBefore', 'lastNameAfter'],
  firstName: ['firstNameBefore', 'firstNameAfter'],
  // … все поля PERSONA_HISTORY_FIELDS
  validUntil: ['validUntilBefore', 'validUntilAfter'],
} as const satisfies Record<PersonaHistoryField, readonly [keyof PersonaChange, keyof PersonaChange]>;
```

`satisfies Record<PersonaHistoryField, …>` даёт ошибку компиляции, если поле из `PERSONA_HISTORY_FIELDS` забыли. Колонки дат (`validFrom*`, `validUntil*`) пишутся через `toDbDate` и читаются через `fromDbDate`: `Date` для даты срока наружу не выходит (_PATTERNS.md, «Даты без времени»).

### 5. Запись — `PersonaHistoryWriter`

`modules/personas/history/persona-history.writer.ts`:

```ts
export interface PersonaHistoryInput {
  readonly personaId: string;
  readonly type: PersonaHistoryType;
  readonly actor: AuditActor;
  /** Номер карты или автономер. Для пин-кода не передаётся никогда. */
  readonly identifierValue?: string;
  readonly changes?: readonly PersonaFieldChange[];
}

/** Единственный способ записать историю сотрудника. */
@Injectable()
export class PersonaHistoryWriter {
  /** Одна запись — в транзакции бизнес-операции, рядом с audit.write. */
  async write(tx: TransactionClient, input: PersonaHistoryInput): Promise<void>;

  /** Много записей (массовые операции, шаг 76) — createMany пачками по 500 строк, в порядке массива. */
  async writeMany(tx: TransactionClient, inputs: readonly PersonaHistoryInput[]): Promise<void>;
}
```

- **Первый параметр — `TransactionClient`, обязательный**, как у `AuditWriter` (шаг 35). История — часть бизнес-операции: операция откатилась — откатилась и запись.
- Снимки актора — как в `AuditWriter`: `actorNameSnapshot = actor.displayName`, `actorLoginSnapshot = actor.login`. `actor = null` — системное действие.
- Колонки берутся из `HISTORY_COLUMNS`. Поле, которого нет в `changes`, остаётся `NULL` с обеих сторон.
- **Пачки по 500.** В одном запросе Postgres принимает не больше 65 535 параметров, а у записи истории их до тридцати. Тысяча записей одним `createMany` может в этот предел не уложиться. Порядок вставки — порядок массива: от него зависят id, а значит и порядок в ленте.
- Писатель ничего не проверяет. Корректность изменений обеспечивает тот, кто их собрал (шаг 72), а пин-код держит CHECK.

### 6. Чтение

**`PersonasRepository.existsIncludingDeleted(db, id): Promise<boolean>`** — первый метод репозитория, который намеренно видит мягко удалённых. Правило шага 58 это разрешает: исключение названо в имени метода. Историю удалённого сотрудника смотрят в корзине (шаг 78), поэтому 404 отдаётся, только если строки нет совсем.

**`modules/personas/history/persona-history.repository.ts`:**

- `findPage(db, personaId, cursor: bigint | undefined, take)` — `where: { personaId, ...(cursor ? { id: { lt: cursor } } : {}) }`, `orderBy: { id: 'desc' }`, `take: take + 1`. Лишняя строка показывает, есть ли следующая страница.

**`modules/personas/history/persona-history.service.ts`:**

- `page(personaId, cursor?: string)`:
  - `existsIncludingDeleted` вернул `false` → `common.notFound`;
  - `BigInt(cursor)`: формат уже проверила схема;
  - `nextCursor` — id последней отданной записи строкой, если строк было больше `PERSONA_HISTORY_PAGE_SIZE`.
- Преобразование строки в `PersonaHistoryEntry`:
  - `id.toString()`;
  - `title` — `EVENT_CATALOG[type]?.title ?? type`;
  - `changes` — по `PERSONA_HISTORY_FIELDS` в их порядке: поле попадает в список, если **хотя бы одна** колонка пары не `NULL`. Не «если `before !== after`»: изменение между двумя записями с одинаковой подписью (шаг 72, ссылки сравниваются по id) тоже должно быть видно. Даты — через `fromDbDate`.

**Контроллер** `modules/personas/history/persona-history.controller.ts`:

| Метод | Путь | Право |
|---|---|---|
| GET | `/personas/:id/history?cursor=` | `personas.history` |

`@UseGuards(SessionGuard, PermissionsGuard)`, `id` — через `entityIdSchema`, query — через `personaHistoryQuerySchema`. Зарегистрируй контроллер, писатель, репозиторий и сервис в `PersonasModule`. Экспортировать их не нужно: вся запись истории живёт внутри модуля персон.

### 7. Неизменяемость

Тест `modules/personas/history/persona-history.guard.spec.ts` — по образцу [`personas.repository-guard.spec.ts`](../../../packages/server/src/modules/personas/personas.repository-guard.spec.ts). Он обходит `src/**/*.ts` (кроме `*.spec.ts` и `src/testing/`) и падает на:

- `/\.personaChange\.(update\w*|upsert|delete\w*)\b/`;
- `/\b(UPDATE|DELETE\s+FROM)\s+"?persona_changes"?\b/i`.

В сообщении — файл и номер строки. Отдельными ожиданиями проверь, что обе регулярки ловят пример нарушения и не ловят `db.personaChange.createMany(`.

### 8. Тесты

Интеграционные (`createIsolatedPrisma`), каждое правило — именованный тест:

- **«запись истории читается так же, как записана»**: одна запись с изменением каждого поля из `PERSONA_HISTORY_FIELDS`, включая «пусто → значение», «значение → пусто» и обе даты. `page()` отдаёт те же `changes` в порядке полей;
- **«у записи о пин-коде не может быть значения»**: прямая вставка `type = 'persona.pinSet'` с `identifier_value = '1234'` отклоняется CHECK. Та же вставка с `NULL` проходит;
- **«запись о карте без номера отклоняется»**;
- **«удаление оператора не стирает историю»**: оператор удалён → `actorUserId = null`, снимки на месте;
- **«порядок записей одной транзакции сохраняется»**: три `write` в одной транзакции (у них одинаковое `occurredAt`) — лента отдаёт их строго в обратном порядке вставки;
- **«writeMany записывает больше одной пачки»**: 1200 записей → в таблице 1200 строк, порядок id совпадает с порядком массива;
- постраничная выдача: 45 записей → страницы 20, 20 и 5 без пересечений; у последней `nextCursor = null`;
- `existsIncludingDeleted` видит мягко удалённого сотрудника; `findById` — по-прежнему нет.

e2e (`createE2eApp`):

- только с `personas.view` → 403; с `personas.history` → 200;
- несуществующий сотрудник → 404; невалидный id → 400; `cursor=abc` → 400;
- **история мягко удалённого сотрудника доступна** → 200;
- `id` в ответе — строка. Ответ вообще сериализуется: `BigInt` в JSON — это 500.

`personas.repository-guard.spec.ts` и новый `persona-history.guard.spec.ts` — зелёные.

## Ловушки

- **`BigInt` не сериализуется в JSON**: `JSON.stringify({ id: 1n })` бросает `TypeError`. Везде, где id уходит наружу, — `toString()`.
- **`now()` в Postgres — время начала транзакции**, а не момент вставки. Поэтому порядок держится на id, а не на `occurredAt`.
- **Таблица `events` в миграции не меняется.** Если Prisma захочет её тронуть — стоп (ADR-0008).

## Ограничения

- Не подключать историю к сервисам сотрудников и идентификаторов — это шаги 72–73. Не делать UI — это шаг 74.
- Никаких `UPDATE` и `DELETE` по `persona_changes` из кода приложения.
- Никакой ротации и очистки истории. Её объём мал: одна строка на действие оператора, при тысяче сотрудников — десятки тысяч строк за годы.
- Не хранить id справочников в истории: только снимки имён. Ссылки на справочники не нужны, а FK на них мешал бы их удалять.
- Никаких JSON-полей и таблиц «поле — значение». Никаких новых зависимостей.

## Паттерны

- Запись — только внутри транзакции бизнес-операции, как `AuditWriter` (_PATTERNS.md, «Транзакции и аудит»).
- Keyset-страницы — как у журнала ([`journal.repository.ts`](../../../packages/server/src/modules/journal/journal.repository.ts)), только курсор проще: один id.
- Каждое правило целостности — отдельный именованный тест на реальной БД.

## После

- `bun run test`, `bun run typecheck` (зелёные)
- Миграция проходит на чистой и на непустой БД; `migrate status` — без дрейфа
- Отметить `[x]` на шаге 71 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

«Было/стало» хранится снимками — текстом, как его видел оператор, а не ссылками на справочники. Группу доступа могут переименовать, должность — удалить, а история должна показывать то, что было на самом деле в момент изменения. Это тот же принцип, что у снимков в журнале событий.
