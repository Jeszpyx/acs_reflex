# Шаг 44. Devices: модель-заглушка и CRUD

**Фаза:** F · **Зависит от:** [43] · **Тип:** серверный + тестовая инфраструктура

## Цель

Первый справочник фазы F: CRUD устройств с аудитом, правами и понятными ошибками. Шаг задаёт серверный образец «модуля справочника», по которому дальше пишутся должности (46), подразделения (47–49), расписания (51–52) и группы доступа (54–55). Поэтому здесь же делается общая тестовая инфраструктура: ею будут пользоваться все модули фаз F–G.

## Контекст

**Модель уже есть.** [`Device`](../../../packages/server/prisma/schema.prisma) заведена на шаге 11 для сидирования: `id`, `name @unique`, `createdAt`, `updatedAt`, связи `accessGroupItems` (у `AccessGroupItem.device` — `onDelete: Restrict`) и `events` (`SetNull`). Миграция на этом шаге **не нужна**. По [README плана](../README.md#контекст) на этапе 1 устройство — заглушка «id + название». Поля подключения (IP, логин, пароль, серийный номер) появятся вместе с ISAPI на этапе 2 — не добавляй их.

Права `devices.view` и `devices.manage` (включает `view`) уже есть в [каталоге прав](../../../packages/shared/src/permissions/catalog.ts). Типы событий `device.created` / `device.updated` / `device.deleted` (шаблон `… {name}`) — в [каталоге событий](../../../packages/shared/src/events/catalog.ts). `AuditTarget` в [`audit.writer.ts`](../../../packages/server/src/modules/audit/audit.writer.ts) уже принимает `device`.

Образец модуля целиком — [`modules/users/`](../../../packages/server/src/modules/users/): контроллер с гардами, сервис с `withDomainEvents` и `AuditWriter`, репозиторий с `PrismaLike`, перехват `P2002` вокруг транзакции (`wrapUniqueViolation`). Правила — раздел «Транзакции и аудит» в [`_PATTERNS.md`](../../PATTERNS.md).

До модуля шаг закрывает две проблемы инфраструктуры:

1. **Шесть e2e-спек копируют одну и ту же подделку `AppConfigService`** — безымянный класс с полями, который компилятор ни с чем не сверяет. Это ~10 строк на файл плюс ~100 строк подготовки: ключи вендора, активация, создание оператора и сессии.

   Цена уже видна. Настройку `eventsRetentionDays` добавил шаг 42, а в подделки её не дописали, и TypeScript промолчал. В e2e она равна `undefined`: порог ротации в `EventsPartitionService` получается `Invalid Date`, сравнение с ним всегда ложно, и ротация партиций в e2e молча не работает. Ни один тест этого не заметил.

   На шагах 67–68 появятся обязательные настройки: ключ пин-кодов и каталог фото. Пока подделка скопирована в каждый файл, каждую такую настройку нужно дописывать в шесть мест, и забытое место снова никто не заметит.
2. **Ошибки ограничений БД** (`P2002` — уникальность, `P2003` — внешний ключ) сейчас обрабатываются только в `users` и только для одного индекса. Справочникам нужно различать, *какое* ограничение нарушено. Форма `error.meta` у Prisma 7 с адаптером `PrismaPg` в проекте нигде не зафиксирована.

## Что сделать

### 0. Тестовая инфраструктура (до модуля)

**a) `src/app.setup.ts`** — функция `configureApp(app: INestApplication): void`. В неё переезжает то, что [`main.ts`](../../../packages/server/src/main.ts) делает с приложением после создания: `cookieParser()` и `setGlobalPrefix('api')`. Её вызывают и `main.ts`, и e2e-хелпер (ниже). Так тестовое приложение не разойдётся с боевым.

**b) `src/testing/test-app-config.ts`** — единственная подделка конфигурации для всех e2e:

```ts
/** Публичный API AppConfigService — keyof класса не включает private-поля. */
export type TestAppConfig = { readonly [K in keyof AppConfigService]: AppConfigService[K] };

export function createTestAppConfig(
  required: { databaseUrl: string; licensePublicKey: string },
  overrides: Partial<TestAppConfig> = {},
): TestAppConfig { ... }
```

Тип `TestAppConfig` выведен из класса. Поэтому **новый геттер в `AppConfigService`, для которого в подделке нет значения, даёт ошибку компиляции**, а не `undefined` в рантайме. В этом и смысл хелпера. Значения по умолчанию возьми из существующих копий (`nodeEnv: 'test'`, `isTest: true`, `isProduction: false`, `port: 0`, `devHwidFile`, `allowedOrigins: ['http://localhost:5173']`) и добавь `eventsRetentionDays: 365`.

В шести существующих e2e-спеках (`grep -rl "overrideProvider(AppConfigService)" packages/server/src`) замени встроенный класс вызовом `createTestAppConfig(...)`. **Больше ничего в этих файлах не меняй.** Перевод их на хелпер из пункта «c» в этот шаг не входит.

**c) `src/testing/e2e-app.ts`** — поднимает приложение для e2e одной строкой. Возьми код из [`users.controller.e2e.spec.ts`](../../../packages/server/src/modules/users/users.controller.e2e.spec.ts) (ключи вендора, `issueKey`, активация, `createSessionFor`, `createOperator`, `mutationHeaders`) и оформи так:

```ts
const e2e = await createE2eApp('devices');           // своя схема Postgres, активация, суперадмин
const viewer = await e2e.operator(['devices.view']); // оператор с правами и сессией
const admin = await e2e.superadmin();                 // клиент от имени суперадмина
const anon = e2e.anonymous();                         // без сессии

const res = await viewer.post('/devices', { name: 'Проходная 1' });
expect(res.status).toBe(403);
expect(res.body.code).toBe('permission.denied');

await e2e.close();  // в afterAll: приложение + схема
```

- клиент: `get(path, query?)`, `post/put/patch(path, body?)`, `delete(path)`, `raw(path, init)` (для загрузки файлов на шаге 68). Возвращает `{ status, body }`, где `body` — разобранный JSON или `undefined` при 204. Мутации сами добавляют `origin`, `x-csrf-token` и cookie;
- опции: `createE2eApp(label, { config?: Partial<TestAppConfig>, override?: (builder: TestingModuleBuilder) => TestingModuleBuilder })`. `override` нужен, например, чтобы подменить интервал heartbeat SSE или генератор превью на шаге 68;
- `e2e.prisma` — `PrismaService` приложения для подготовки данных и проверок;
- хелпер сам вызывает `setupZodLocale()` до создания приложения, как `main.ts`. Иначе сообщения валидации в e2e будут английскими, а в боевом сервере — русскими, и тесты на `fieldErrors` проверят не тот текст.

**d) `src/testing/expect-app-exception.ts`** — вынеси сюда `expectAppException(promise, code)` из [`users.service.spec.ts`](../../../packages/server/src/modules/users/users.service.spec.ts): им будут пользоваться интеграционные тесты всех модулей. Старый файл не трогай.

**e) `src/common/database/prisma-errors.ts`** — распознавание нарушений ограничений:

```ts
export function isUniqueViolation(error: unknown): boolean;      // P2002
export function isForeignKeyViolation(error: unknown): boolean;  // P2003
/** Какое ограничение нарушено: имя индекса или список полей — в той форме, которую реально отдаёт Prisma 7 + PrismaPg. */
export function violatedConstraint(error: unknown): string | undefined;
```

Форму `error.meta` **не угадывай и не бери из памяти**: с адаптерами Prisma она не такая, как в классическом клиенте (`meta.target` может отсутствовать, а сведения лежать глубже). Сначала напиши интеграционный тест `prisma-errors.spec.ts` на изолированной схеме (`createIsolatedPrisma`). Он вызывает три нарушения и печатает `error` целиком:

1. дубль `devices.name` — обычный уникальный индекс `devices_name_key`;
2. два корневых подразделения с одним именем — **частичный** индекс `departments_unique_root_name`, созданный ручным SQL (Prisma о нём не знает);
3. удаление устройства, на которое ссылается `access_group_items` (`Restrict`).

По выводу реализуй хелперы и опиши найденную форму в JSDoc. Печать из теста убери, проверки оставь: `isUniqueViolation` истинно в случаях 1 и 2, `isForeignKeyViolation` — в случае 3, `violatedConstraint` в каждом случае позволяет отличить одно ограничение от другого. Если для частичного индекса Prisma не отдаёт ничего, кроме кода, — зафиксируй это тестом и в JSDoc. Тогда сервисы различают такие нарушения предварительной проверкой, а не по имени.

**f) Зависимости.** Две правки в `package.json`, обе без новых пакетов:

- у трёх зависимостей версия записана с `^`, хотя AGENTS.md («Версии») требует фиксированных: `pg` (сервер), `@types/express` (сервер), `@types/bun` (корень). Замени на точные версии, которые уже стоят в `bun.lock`: `8.23.0`, `5.0.6`, `1.4.2`;
- удали `@tanstack/react-table` из зависимостей клиента. Пакет нигде не импортируется, а таблицы в проекте делаются на Mantine `Table` (решение в [README](../README.md#принятые-решения)). Пока пакет установлен, агент на UI-шаге может решить, что им нужно пользоваться.

После `bun install` проверь `git diff bun.lock`: в нём меняются только эти записи, ни одна другая версия не сдвинулась.

### 1. Shared

`packages/shared/src/schemas/common.ts` — общие части схем для всех справочников:

```ts
/** Идентификатор записи в пути запроса. Невалидный UUID — 400, а не 500 от Postgres. */
export const entityIdSchema = z.uuid('Некорректный идентификатор');

/** Название записи справочника. */
export const directoryNameSchema = z
  .string()
  .trim()
  .min(1, 'Укажите название')
  .max(100, 'Не длиннее 100 символов');
```

`packages/shared/src/schemas/device.ts`:

- `saveDeviceSchema = z.object({ name: directoryNameSchema })` — одна схема и для создания, и для изменения. Изменение в справочниках — это **полная замена редактируемых полей** (`PUT`), а не частичное обновление;
- `DeviceItem`: `id`, `name`, `accessGroupCount` (в скольких группах доступа используется устройство — экран шага 45 так объясняет, почему его нельзя удалить), `createdAt`, `updatedAt` (ISO-строки).

Экспортируй оба файла из [`shared/src/index.ts`](../../../packages/shared/src/index.ts).

### 2. Коды ошибок

В [`codes.ts`](../../../packages/shared/src/errors/codes.ts), секция «Устройства»:

| Код | Статус | Шаблон | params |
|---|---|---|---|
| `device.nameTaken` | 409 | `Устройство «{name}» уже есть` | `name` |
| `device.inUse` | 409 | `Устройство «{name}» используется в группах доступа: {accessGroups}` | `name`, `deviceId`, `accessGroups` (имена через запятую), `accessGroupId` (первая группа — для ссылки) |

`device.nameTaken` бросай **с `fieldErrors: { name: <тот же текст> }`** (`formatErrorMessage('device.nameTaken', { name })`). Тогда форма на клиенте подсветит поле сама, без отдельной обработки этого кода. Это правило для всех ошибок «имя занято» в фазе F.

### 3. Модуль `modules/devices/`

Структура как у `users`: `devices.repository.ts`, `devices.service.ts`, `devices.controller.ts`, `devices.module.ts`. Модуль подключи в [`app.module.ts`](../../../packages/server/src/app.module.ts). Модуль импортирует `AuthModule`, `PermissionsModule` и `AuditModule`. `DatabaseModule`, `DomainEventsModule` и `SseModule` (он даёт `OUTBOX_POKER`) глобальные.

| Метод | Путь | Право | Гарды |
|---|---|---|---|
| GET | `/devices` | `devices.view` | `SessionGuard, PermissionsGuard` |
| GET | `/devices/:id` | `devices.view` | то же |
| POST | `/devices` | `devices.manage` | `+ CsrfGuard` |
| PUT | `/devices/:id` | `devices.manage` | `+ CsrfGuard` |
| DELETE | `/devices/:id` | `devices.manage` | `+ CsrfGuard`, ответ 204 |

`:id` валидируй так: `@Param('id', new ZodValidationPipe(entityIdSchema))`.

Методы репозитория принимают `db: PrismaLike` первым параметром и не открывают `$transaction` внутри:

- `findAll` — по `name`, со счётчиком `_count.accessGroupItems`;
- `findById`, `create`, `update`, `deleteById`;
- `findAccessGroupsUsing(db, deviceId)` → `{ id, name }[]` групп, в которые входит устройство.

Сервис:

- **create.** Внутри `withDomainEvents`: создать запись и вызвать `audit.write({ type: 'device.created', actor, target: { device }, params: { name } })`. `P2002` перехватывай вокруг всей транзакции → `device.nameTaken`.
- **update.** Записи нет → `common.notFound`. Если `name` не изменилось, верни запись **без записи в БД и без события**: иначе лишняя запись на SD и мусор в журнале. Иначе обнови и запиши `device.updated`. `P2002` → `device.nameTaken`.
- **remove.** Внутри транзакции:
  - записи нет → `common.notFound`;
  - `findAccessGroupsUsing` вернул группы → `device.inUse` со списком групп;
  - иначе **сначала** `audit.write('device.deleted', target: { device })`, **потом** `deleteById`.

  Порядок обязателен. Событие, записанное после удаления, ссылалось бы на несуществующую строку и нарушило бы FK. Событие, записанное до удаления, получит `deviceId = NULL` по `SetNull` и сохранит имя в снапшоте (так же сделано в `UsersService.remove`).

  Транзакция может упасть на `P2003`: устройство включили в группу между проверкой и удалением. Тогда после отката **заново прочитай группы** и брось тот же `device.inUse` с полным списком. Если бросить ошибку без параметра, в тексте так и останется плейсхолдер `{accessGroups}`.

Все ответы собирай функцией `toDeviceItem`, даты переводи через `toISOString()`.

### 4. Тесты

`prisma-errors.spec.ts` — см. пункт 0e.

`devices.service.spec.ts` — интеграционный, `createIsolatedPrisma('devices-service')`. Сервис собирается вручную, как в `users.service.spec.ts` (с заглушкой `OutboxPoker`):

- создание записывает устройство, одно событие `device.created` и одну запись `event_outbox`;
- дубль названия → `device.nameTaken`, в `fieldErrors.name` есть текст;
- переименование записывает `device.updated`; сохранение без изменений событий не пишет;
- удаление неиспользуемого устройства: строки нет, у события `device.deleted` `deviceId = null`, а в `deviceNameSnapshot` — прежнее имя;
- **«устройство из группы доступа удалить нельзя»** — группу и элемент создай прямо через Prisma (API групп появится на шаге 54). Ожидается `device.inUse`, в `params.accessGroups` — имя группы, устройство на месте.

`devices.controller.e2e.spec.ts` — через `createE2eApp`:

- каждый из пяти эндпоинтов без права → 403 `permission.denied`; с `devices.view` чтение даёт 200, а мутации — 403;
- с `devices.manage` проходит полный цикл: `POST` → `PUT` → `DELETE`;
- без сессии → 401;
- `GET /devices/not-a-uuid` → 400 `common.validation`, **а не 500**. Для несуществующего id в тестах бери `crypto.randomUUID()`: nil-UUID из нулей Zod может не принять;
- в теле ответа ровно поля `DeviceItem`.

### 5. `_PATTERNS.md`

Добавь в [`_PATTERNS.md`](../../PATTERNS.md) два коротких раздела:

- «e2e-тест модуля» — пример с `createE2eApp` вместо ручной подготовки; `createTestAppConfig` — единственная подделка конфига;
- «Нарушение ограничений БД» — хелперы `prisma-errors.ts` и правило: предварительная проверка даёт понятную ошибку, а перехват вокруг транзакции защищает от гонки.

## Ловушки

- **`P2002` и `P2003` перехватывай вокруг `withDomainEvents`, а не внутри колбэка.** Ошибка может всплыть на коммите, а после ошибки внутри транзакции Postgres не выполнит в ней ни одного запроса.
- **Событие удаления пиши до `delete`.** После удаления вставка события с `deviceId` упадёт на FK.
- **`z.uuid()` в Zod 4 строгий**: проверяет версию и вариант UUID. Идентификаторы Prisma (`@default(uuid())`) ему соответствуют, самодельные строки в тестах — не обязательно.

## Ограничения

- Модель `Device` не менять, полей этапа 2 не добавлять.
- UI — шаг 45. Здесь только API.
- В существующих e2e-спеках — только замена подделки конфига, ничего больше.
- Никаких новых зависимостей (`supertest` не нужен — `fetch` уже используется). Удаление `@tanstack/react-table` и фиксация версий из пункта 0f — не новые зависимости.
- Каждый эндпоинт с `@RequirePermissions` — иначе упадёт матричный тест шага 79.

## Паттерны

- Структура модуля, транзакции и аудит — `_PATTERNS.md` и `modules/users/`.
- `AppException` с кодом из реестра; голый `throw` запрещён.
- Интеграционные тесты — на реальной БД в своей схеме, Prisma не мокается.

## После

- `bun run test` (зелёные — **все**, включая шесть переделанных e2e-спек)
- `bun run typecheck` (зелёные)
- `grep -rn '"\^\|"~' package.json packages/*/package.json` — пусто; `git diff bun.lock` — только записи из пункта 0f
- Отметить `[x]` на шаге 44 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Шаг больше соседних, потому что половина его — вложение в тринадцать следующих модулей. Если хелперы окажутся неудобными, это проявится уже на шаге 46. Править их лучше сразу, пока ими пользуется один модуль.
