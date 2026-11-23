# Шаг 57. Persona: модель, срок доступа, миграция

**Фаза:** G · **Зависит от:** [56] · **Тип:** серверный (миграция) + shared

## Цель

Завести таблицу сотрудников со всеми связями и ограничениями, на которые опираются следующие тринадцать шагов. Заодно сразу проверить правила целостности справочников: с появлением сотрудников они начинают действовать.

## Контекст

«Сотрудник» (в коде — `Persona`) — человек, которому выдаётся доступ на объект. Не путать с `User` — оператором системы.

Решения из [README плана](../README.md#персоны) и AGENTS.md:

- **мягкое удаление** через `deletedAt`; фильтр удалённых — **только в репозитории** (шаг 58);
- `onDelete`: **`Restrict`** для подразделения и группы доступа, **`SetNull`** для должности;
- «Дубликаты ФИО — предупреждение с подтверждением, не запрет» (шаг 58);
- **срок доступа** — две даты `validFrom` / `validUntil` (README, «Персоны»): включительно, `NULL` — без ограничения, тип `date`, «сегодня» считает приложение;
- у модели `Event` уже есть колонка `personaId` **без FK**: комментарий в схеме прямо говорит, что связь появится на этом шаге.

**Состав полей ниже — решение плана; не расширяй его.** Не добавляй пол, дату рождения, фото в самой таблице и прочее. Идентификаторы (карты, номера, пин-код, фото) — отдельные таблицы шагов 65–68. Остального в плане этапа 1 нет, а nullable-колонку можно добавить позже без переделки.

**Зачем срок доступа сейчас, если устройств ещё нет.** На этапе 2 он уходит в терминал (ISAPI `UserInfo.Valid`), и терминал сам перестаёт пускать сотрудника после даты окончания — даже без связи с сервером. На этапе 1 срок виден в списке и в карточке, по нему работает фильтр (шаг 63). Если завести его только на этапе 2, у всех сотрудников, внесённых за этап 1, срока не окажется.

**Таблица `events` партиционирована ручным SQL** ([ADR-0008](../../adr/0008-events-partitioning.md)). FK из `events` — это изменение этой таблицы, поэтому миграция делается **только через `--create-only`, и сгенерированный SQL нужно прочитать глазами**.

## Что сделать

### 1. Модель

```prisma
/// Сотрудник — человек, которому выдаётся доступ. Не путать с User (оператор системы).
///
/// Мягкое удаление (deletedAt): запись остаётся ради истории и восстановления
/// (шаг 78). Фильтр удалённых — ТОЛЬКО в PersonasRepository (AGENTS.md).
model Persona {
  id String @id @default(uuid()) @db.Uuid

  lastName   String  @map("last_name")
  firstName  String  @map("first_name")
  middleName String? @map("middle_name")

  /// ФИО в нормализованном виде (normalizePersonaName из shared) — для поиска,
  /// сортировки и проверки однофамильцев. Пишет только репозиторий.
  searchName String @map("search_name")

  /// Табельный номер. Уникален среди НЕудалённых (частичный индекс в миграции):
  /// номер уволенного можно выдать новому сотруднику.
  personnelNumber String? @map("personnel_number")

  departmentId String     @map("department_id") @db.Uuid
  department   Department @relation(fields: [departmentId], references: [id], onDelete: Restrict)

  accessGroupId String      @map("access_group_id") @db.Uuid
  accessGroup   AccessGroup @relation(fields: [accessGroupId], references: [id], onDelete: Restrict)

  positionId String?   @map("position_id") @db.Uuid
  position   Position? @relation(fields: [positionId], references: [id], onDelete: SetNull)

  phone String?
  note  String?

  /// Срок доступа: обе даты включительно, NULL — без ограничения с этой стороны.
  /// @db.Date, а не timestamp: у срока нет часового пояса — «по 31.12» значит
  /// «по 31.12» где угодно. На этапе 2 уходит в терминал (ISAPI UserInfo.Valid),
  /// и терминал сам закрывает доступ по дате даже без связи с сервером.
  /// Статус («действует» / «истёк») не хранится — вычисляется (validityStatus).
  validFrom  DateTime? @map("valid_from") @db.Date
  validUntil DateTime? @map("valid_until") @db.Date

  deletedAt DateTime? @map("deleted_at")

  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  events Event[]

  @@index([departmentId])
  @@index([accessGroupId])
  @@index([positionId])
  @@index([searchName])
  @@map("personas")
}
```

- Допиши `///`-комментарии к `department`, `accessGroup` и `position`: **почему** там `Restrict` или `SetNull`. Стиль схемы — объяснять «почему», а не «что».
- Добавь обратные связи `personas Persona[]` в `Department`, `AccessGroup` и `Position`.
- В `Event` добавь `persona Persona? @relation(fields: [personaId], references: [id], onDelete: SetNull)`, а комментарий «модели Persona пока нет…» замени на актуальный.

### 2. Shared: имя сотрудника

`shared/src/personas/name.ts`:

```ts
/** «Иванов Иван Иванович» / «Иванов Иван» — для событий, ошибок, заголовков. */
export function personaFullName(p: { lastName: string; firstName: string; middleName?: string | null }): string;
/** Нижний регистр, ё → е, пробелы схлопнуты, обрезаны: «Фёдоров  Иван» → «федоров иван». */
export function normalizePersonaName(p: { lastName: string; firstName: string; middleName?: string | null }): string;
/** То же для строки поиска (шаг 59): normalizeSearchText('  ФЁДОР ') → 'федор'. */
export function normalizeSearchText(value: string): string;
```

Unit-тесты: без отчества; с отчеством; `ё` и `Ё`; лишние пробелы; дефис в фамилии сохраняется.

### 3. Shared: срок доступа

`shared/src/personas/validity.ts` — чистые функции. Ими пользуются сервер (фильтр, шаг 63) и клиент (список, форма, карточка):

```ts
/** Диапазон дат, который принимают терминалы Hikvision: верхняя граница — 32-битное время. */
export const VALIDITY_MIN_DATE = '2000-01-01';
export const VALIDITY_MAX_DATE = '2037-12-31';

export const VALIDITY_STATUSES = ['active', 'pending', 'expired'] as const;
export type ValidityStatus = (typeof VALIDITY_STATUSES)[number];

/**
 * Статус срока доступа на дату today. Все даты — строки 'ГГГГ-ММ-ДД':
 * такие строки сравниваются как даты обычным < и >, без Date.
 */
export function validityStatus(
  range: { validFrom: string | null; validUntil: string | null },
  today: string,
): ValidityStatus;

/** Местная дата 'ГГГГ-ММ-ДД' по часам среды выполнения (браузер или сервер). */
export function localDateString(date: Date): string;
```

- `pending` — `validFrom > today`; `expired` — `validUntil < today`; иначе `active`. Границы включительно: в день `validUntil` доступ ещё действует.
- `localDateString` собирает строку из `getFullYear()`, `getMonth()`, `getDate()` — местного времени. **Не через `toISOString()`**: он даёт дату по UTC, и с 00:00 до 03:00 по Минску «сегодня» оказалось бы вчерашним числом.

Unit-тесты:

- день начала и день окончания — `active`;
- `NULL` с одной и с обеих сторон;
- `pending` и `expired`;
- при `process.env.TZ = 'Europe/Minsk'`: `localDateString(new Date(2026, 11, 31, 23, 59))` → `'2026-12-31'`, `localDateString(new Date(2027, 0, 1, 0, 30))` → `'2027-01-01'`. Реализация через `toISOString()` на второй проверке дала бы `'2026-12-31'` — ради этого тест и нужен. В `afterEach` верни исходный `TZ`.

### 4. Каталог событий: ФИО в именительном падеже

**ФИО нигде не склоняется**: для склонения нужна библиотека (запрет №2). А шаблоны идентификаторов в [каталоге событий](../../../packages/shared/src/events/catalog.ts) (шаг 34) написаны так, будто склонение есть: `Сотруднику {fio} присвоена карта…` превратится в «Сотруднику Иванов Иван Иванович присвоена карта». Исправь их все сразу, до того как шаги 65–68 начнут писать такие события: `summary` сохраняется в `events` готовой строкой, и старые записи потом уже не исправить.

| Тип | `title` | `template` |
|---|---|---|
| `persona.cardAssigned` | Выдача карты | `{fio}: выдана карта {cardNo}` |
| `persona.cardRevoked` | Отзыв карты | `{fio}: отозвана карта {cardNo}` |
| `persona.plateAssigned` | Закрепление автономера | `{fio}: закреплён автономер {plateNo}` |
| `persona.plateRevoked` | Открепление автономера | `{fio}: откреплён автономер {plateNo}` |
| `persona.pinSet` | Установка пин-кода | `{fio}: установлен пин-код` |
| `persona.pinCleared` | Сброс пин-кода | `{fio}: сброшен пин-код` |
| `persona.photoChanged` | Изменение фото | `{fio}: изменена фотография` |

Шаблоны `Создан сотрудник {fio}` и соседние уже в именительном падеже — их не трогай. Ключи типов не меняй: они не выводятся в интерфейс.

В шапку каталога допиши правило: `{fio}` в шаблоне — только в именительном падеже.

Тест в `catalog.spec.ts` — **«шаблоны не требуют склонять ФИО»**: у каждого шаблона с `{fio}` плейсхолдер стоит либо в начале (`{fio}: …`), либо после слова «сотрудник» в именительном падеже (`сотрудник {fio}`). «Сотруднику {fio}» и «У сотрудника {fio}» тест должен отклонять — проверь это отдельными ожиданиями на строках-примерах.

### 5. Миграция

```bash
cd packages/server
bunx --bun prisma migrate status                     # до начала — без дрейфа
bunx --bun prisma migrate dev --create-only --name personas
```

Открой сгенерированный SQL и **до применения** проверь:

- есть `CREATE TABLE "personas"`, индексы и FK из `personas`: на `departments` (`ON DELETE RESTRICT`), на `access_groups` (`RESTRICT`), на `positions` (`SET NULL`);
- таблица `events` меняется **ровно одной командой**: `ALTER TABLE "events" ADD CONSTRAINT "events_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE SET NULL …`;
- **нет** `DROP TABLE "events"`, `CREATE TABLE "events"` и упоминаний партиций `events_YYYY_MM`. Если они есть — **остановись и сообщи**, миграцию не применяй.

Допиши вручную частичный уникальный индекс и проверку срока:

```sql
-- Табельный номер уникален только среди неудалённых сотрудников:
-- номер уволенного можно выдать новому.
CREATE UNIQUE INDEX "personas_personnel_number_active_key"
  ON "personas" ("personnel_number")
  WHERE "deleted_at" IS NULL AND "personnel_number" IS NOT NULL;

-- Срок доступа: начало не позже конца. Границы 2000–2037 держит схема Zod,
-- а не БД: это ограничение терминалов, а не целостности данных.
ALTER TABLE "personas" ADD CONSTRAINT "personas_valid_range"
  CHECK ("valid_from" IS NULL OR "valid_until" IS NULL OR "valid_from" <= "valid_until");
```

Затем выполни `bunx --bun prisma migrate dev` и `migrate status`. Если `migrate dev` предложит сбросить базу (`reset`) — **откажись и остановись**. Это признак дрейфа, и сброс уничтожит данные разработки, ничего не починив.

FK из партиционированной `events` на обычную таблицу Postgres поддерживает — так уже устроены `actor_user_id`, `device_id` и остальные. Снимок схемы для тестов ([`e2e-database.ts`](../../../packages/server/src/testing/e2e-database.ts)) переносит такие FK сам. Проверь это прогоном тестов, а не чтением кода.

### 6. Правила удаления справочников

С этого шага на справочники ссылаются сотрудники — **в том числе мягко удалённые**: FK о `deletedAt` ничего не знает.

Коды:

| Код | Статус | Шаблон |
|---|---|---|
| `department.hasPersonas` | 409 | `Нельзя удалить подразделение «{name}»: к нему привязаны сотрудники (в том числе удалённые)` |
| `accessGroup.hasPersonas` | 409 | `Нельзя удалить группу доступа «{name}»: к ней привязаны сотрудники (в том числе удалённые)` |

- `DepartmentsService.remove`: при `P2003` вокруг транзакции после отката заново проверь, есть ли дети. Есть → `department.hasChildren`, нет → `department.hasPersonas`. **Не пиши запрос к таблице сотрудников в модуле подразделений** — он там не нужен: причину сообщает сам отказ БД.
- `AccessGroupsService.remove`: `P2003` → `accessGroup.hasPersonas`.
- Должности: ничего не меняй, `SetNull` сработает сам.

### 7. `AuditWriter`

`AuditTarget.persona` остаётся `{ id: string; fio: string }`: ФИО вычисляется, в модели его нет. Обнови только комментарий о шаге 57.

### 8. Тесты

Интеграционные. Сервиса ещё нет, поэтому сотрудников создавай через Prisma, а `searchName` — через `normalizePersonaName`. Каждое правило — отдельный именованный тест:

1. **«нельзя удалить подразделение с сотрудниками»** → `department.hasPersonas`;
2. **«…в том числе с мягко удалёнными»** — единственный сотрудник подразделения удалён (`deletedAt` заполнен) → тот же отказ;
3. **«подразделение с вложенными и сотрудниками — отказ из-за вложенных»** → `department.hasChildren`: предварительная проверка детей срабатывает первой;
4. **«нельзя удалить группу доступа с сотрудниками»** → `accessGroup.hasPersonas`;
5. **«удаление должности обнуляет её у сотрудников»** — включая удалённых;
6. **«табельный номер уникален среди неудалённых»** — два активных сотрудника с одним номером → отказ БД;
7. **«табельный номер удалённого можно выдать новому»**;
8. **«событие переживает удаление сотрудника»** — событие с `personaId`, затем физическое удаление строки (только в тесте!) → `personaId = null`, `personaNameSnapshot` на месте;
9. **«событие не может ссылаться на несуществующего сотрудника»** — вставка события со случайным `personaId` отклоняется FK;
10. событие с `personaId` вставляется в партицию следующего месяца: FK работает на всех партициях;
11. **«БД не допускает срок доступа, где начало позже конца»** — прямая вставка `validFrom = 2026-12-31`, `validUntil = 2026-01-01` отклоняется CHECK; одинаковые даты (доступ на один день) и `NULL` с любой стороны — допустимы;
12. дата срока хранится без времени: записанное `new Date('2026-12-31T00:00:00Z')` читается обратно как `2026-12-31` (`toISOString().slice(0, 10)`).

Unit-тесты `name.ts` и `validity.ts` — в `shared` (пункты 2 и 3), тест каталога — пункт 4.

## Ограничения

- Репозиторий, сервис и API сотрудников не писать — это шаг 58.
- Не добавлять поля сверх пункта 1 и не создавать таблицы идентификаторов — это шаги 65–68.
- Не хранить статус срока доступа колонкой: он меняется сам с течением времени, и хранимое значение устаревало бы каждую полночь.
- Не использовать `CURRENT_DATE` и `now()` Postgres для «сегодня»: контейнер БД живёт в UTC. «Сегодня» — `localDateString(new Date())` в приложении.
- В модулях подразделений и групп — никаких запросов к `personas`.
- `db push` запрещён; `migrate reset` на базе разработки — только с явного согласия.
- Никаких новых зависимостей.

## Паттерны

- Комментарии в схеме объясняют «почему», как в существующих моделях.
- Миграции, затрагивающие `events`, — через `--create-only` с чтением SQL (ADR-0008).
- Каждое правило целостности — отдельный именованный тест.

## После

- `bun run test`, `bun run typecheck` (зелёные)
- `bunx --bun prisma generate` отработал; миграция применяется на чистой БД; `migrate status` — без дрейфа
- Отметить `[x]` на шаге 57 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Главный тест — №2. Оператор видит в подразделении ноль сотрудников (удалённые скрыты), а удалить подразделение не может. Сообщение об отказе обязано упомянуть удалённых — иначе оператор будет искать ошибку в системе.
