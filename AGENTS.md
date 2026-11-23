# СКУД «Рефлекс» — соглашения проекта

Система контроля и управления доступом. Bun-монорепозиторий: NestJS-сервер, React-клиент, общий пакет `shared`.
Сервер на Orange/Raspberry Pi управляет терминалами распознавания лиц по ISAPI.

## Что читать

| Задача | Документ |
|---|---|
| Как устроена система | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Модуль, который трогаешь (API, права, файлы) | [docs/modules/](docs/modules/) |
| Таблицы, ограничения БД | [docs/DATA_MODEL.md](docs/DATA_MODEL.md) + `packages/server/prisma/schema.prisma` |
| Как данные идут через систему | [docs/DATA_FLOW.md](docs/DATA_FLOW.md) |
| **Перед написанием модуля** — образцы кода | [docs/PATTERNS.md](docs/PATTERNS.md) |
| Запуск, тесты, миграции, env, ловушки | [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) |
| Плата: стенд, выпуск версии, изделия заказчикам (`bun run board`, `release`, `board:factory`) | [docs/BOARDS.md](docs/BOARDS.md) |
| **Перед шагом [UI]** | [docs/ui/DESIGN.md](docs/ui/DESIGN.md) |
| Почему решено так | [docs/adr/README.md](docs/adr/README.md), [docs/plan/README.md](docs/plan/README.md) |
| Задание и статус шага | `docs/plan/steps/NNN-*.md` или [stage2-devices.md «Шаги»](docs/plan/stage2-devices.md#шаги); [PROGRESS.md](docs/plan/PROGRESS.md) |
| Этап 3: зоны, направления, доступ по зонам | [docs/plan/stage3-territories.md](docs/plan/stage3-territories.md), ADR-0025, ADR-0026 |
| Этап 4: отчёты, PDF, рабочее время | [docs/plan/stage4-reports.md](docs/plan/stage4-reports.md), ADR-0029, ADR-0030, ADR-0031 |
| Этап 5: рассылки (Telegram и почта) | [docs/plan/stage5-notifications.md](docs/plan/stage5-notifications.md), ADR-0032, ADR-0034, ADR-0035 (надёжная доставка) |
| Этап 6: домофония, номера, SIP-станция | [docs/plan/stage6-intercom.md](docs/plan/stage6-intercom.md), ADR-0033, ADR-0042 |
| SSE, уведомления по вкладке, тревоги | [docs/modules/journal-sse.md](docs/modules/journal-sse.md), ADR-0036 (шаги 192–199) |
| Сроки хранения файлов, архив журнала `events_archive`, «+ архивные события» | [ADR-0047](docs/adr/0047-storage-retention-and-events-archive.md) (шаги 232–240) |
| Прогноз заполнения карты памяти, `disk.fillingSoon/Fast` | [ADR-0048](docs/adr/0048-storage-fill-forecast.md) (шаги 241–244) |

## Работа по шагам

Задание на шаг — `docs/plan/steps/NNN-*.md` (шаги 1–78 и 130–244) или раздел «Шаги» в `stage2-devices.md` (85–129). Делай
**ровно один шаг** за раз и ровно то, что в нём написано.

- Не забегай вперёд: не создавай файлы будущих шагов, даже если «логично сразу».
- Не расширяй объём по своей инициативе. Заметил проблему вне шага — напиши о ней, не чини молча.
- Отметил шаг сделанным в `PROGRESS.md` (одна строка) — только после зелёных тестов. Подробная заметка о
  реализации — в `docs/plan/progress-log.md`; незакрытое — в «Открытые хвосты» PROGRESS.
- Шаг изменил API, таблицы, поток данных или правило — обнови соответствующий файл `docs/` в том же коммите.

## Запреты

Нарушение любого — повод переделать работу.

1. **Никаких JSON/JSONB-полей в БД.** Ни `Json`, ни `Json?`, ни массивов скаляров. Всё реляционно, отдельными
   таблицами и колонками. Структуру JSON невозможно безопасно мигрировать.
2. **Никаких новых зависимостей без спроса.** Если кажется, что нужна библиотека — спроси. Сначала ищи решение во
   встроенном в Bun.
3. **`Bun.password`, а не bcrypt/argon2.** Хэширование паролей операторов — только встроенным модулем. Пин-коды
   сотрудников **не хэшируются, а шифруются** встроенным `node:crypto`: терминалам нужен пин в открытом виде (ADR-0009).
4. **События неизменяемы.** Никаких `UPDATE`/`DELETE` по таблице `events` из кода приложения (то же для
   `events_archive`, `persona_changes`, `passage_outcomes`, `report_documents`, `intercom_missed_calls` и
   `intercom_missed_call_recipients`).
5. **Никаких секретов в репозитории.** Приватный ключ лицензий, пароли БД, ключ пин-кодов — только в env и `.gitignore`.
6. **Пин-код нигде не логируется и не отдаётся** — ни в логах, ни в событиях, ни в истории изменений, ни в ответах
   API. Ни в открытом, ни в зашифрованном виде.

## Версии

Фиксированные, **без** `^` и `~` — `bun install` не должен подтянуть ничего нового:

```
bun              1.4.2
prisma           7.10.0     ← НЕ 8.x (RC, см. docs/adr/0001)
@prisma/client   7.10.0
@nestjs/core     12.0.3
typescript       5.9.3      ← НЕ 7 (docs/adr/0003)
react            19.3.0
@mantine/core    9.6.1
vite             8.3.0
zod              4.6.5
```

Не запускай `bunx prisma@latest` — `latest` сейчас указывает на RC 8.x.

## Язык

- **Имена** (переменные, типы, файлы) — английский.
- **Комментарии в коде** — русский: так написан почти весь код. Английские комментарии в существующих файлах не
  переводить.
- **Тексты для пользователя** — русский, только в словарях `shared/src/messages/`. Никаких русских строк в
  компонентах и сервисах.
- **Сообщения для разработчика** (`throw new Error('Root element #root not found')`) — английские, в словарь не идут.
- **Общение с пользователем и коммиты** — русский.

### Куда класть текст интерфейса

Любая русская строка, которую увидит пользователь, идёт в [`shared/src/messages/ui.ts`](packages/shared/src/messages/ui.ts)
— в секцию своего экрана. В компоненте только ссылка: `<Button>{UI_MESSAGES.common.save}</Button>`.

1. **Текст с подстановкой — функция в словаре**, а не шаблон в разметке: `welcomeMessage(name)`,
   `hardwareGraceMessage(days)`. Туда же — склонение (`pluralizeDays`).
2. **Ошибки в словарь НЕ дублируются**: они приходят с сервера готовыми в `message` (`ERROR_CATALOG`). Фолбэк, когда
   ответа нет, — `formatErrorMessage('common.internal')`.

Проверка перед коммитом — должно быть пусто. `\p{Cyrillic}`, а не `[А-Яа-я]`: в Git Bash диапазон ловит «—» и «·».

```bash
grep -rnP "\p{Cyrillic}" packages/client/src packages/server/src/modules/reports --include=*.tsx --include=*.ts | grep -v "\.spec\.ts" | grep -vE "^[^:]+:[0-9]+:\s*(//|\*|/\*|\{/\*)"
```

## Ошибки

Единый формат для UI и внешнего API. Никогда не бросай голый `throw new Error('текст')` из бизнес-логики.

```ts
// код — только в shared/src/errors/codes.ts (статус + шаблон)
throw new AppException('persona.cardTaken', { cardNo, fio, personaId });
// → { code, message: 'Карта … уже выдана — владелец: …', params: {…}, fieldErrors?: {…} }
```

- В `params` всегда клади **идентификаторы** (`personaId`), а не только текст: по ним клиент строит ссылку.
- **ФИО не склоняется** (нужна библиотека): `{fio}` только в именительном падеже — `… — владелец: {fio}`,
  `{fio}: выдана карта {cardNo}`. Шаблон «Сотруднику {fio} …» даст «Сотруднику Иванов Иван».

## База данных

- Схема: `packages/server/prisma/schema.prisma`. Изменения — только через `prisma migrate dev`, никогда `db push`.
  CHECK и частичные индексы пишутся в `migration.sql` руками.
- Журнал `events` — **один на всё** ([ADR-0023](docs/adr/0023-unified-events-journal.md)): записи аудита (`type`
  задан) и события терминала (`type IS NULL`). Партиционирован ручным SQL, частично вне контроля Prisma, без FK,
  хранится бессрочно. Перед `migrate dev` читай [ADR-0008](docs/adr/0008-events-partitioning.md) и ADR-0023.
  Читая события терминала устройства в тесте, фильтруй `type: null`. Архив — `events_archive` той же структуры
  ([ADR-0047](docs/adr/0047-storage-retention-and-events-archive.md)); новая колонка — в обе таблицы.
- Лимиты (5 карт, 5 номеров, 1 пин, 8 интервалов, 128 групп) — колонка `slot` + CHECK + unique-индекс, **а не
  проверка `COUNT` в коде** — иначе гонки.
- Мягко удалённые сотрудники (`deletedAt`) фильтруются **только в `PersonasRepository`**. Прямой
  `prisma.persona.findMany` вне репозитория — ошибка ревью.
- `onDelete`: `Restrict` для подразделения и группы доступа, `SetNull` для должности.
- Даты срока доступа — строка `ГГГГ-ММ-ДД` до `toDbDate`/`fromDbDate`; «сегодня» — `localDateString`, не
  `CURRENT_DATE`.

## Сервер

- Feature-модули в `packages/server/src/modules/`, общее — в `common/`. Структура и образцы — [PATTERNS](docs/PATTERNS.md).
- **Доступ закрыт по умолчанию.** Единственный глобальный `AccessGuard` (`modules/access/`) проверяет каждый
  маршрут: лицензия → сессия → CSRF на изменяющих методах → права. Маршрут объявляет ровно одно:
  `@RequirePermissions(...)`, `@SessionOnly()` (только сессия) или `@Public()` (без сессии). Без объявления —
  отказ 403. `@UseGuards` для доступа не используется. Матричный тест `access.matrix.e2e.spec.ts` обходит все
  маршруты; новый `@Public`/`@SessionOnly` требует правки его закрытого списка.
- Валидация входа — Zod-схемами из `shared`, через `ZodValidationPipe`. Не дублируй схемы на сервере.
- Аудит пишется `AuditWriter` **внутри той же транзакции**, что и бизнес-операция.
- **Транзакцию открывает сервис, не репозиторий.** Методы репозитория принимают `PrismaLike` первым параметром.
- **Транзакция с `AuditWriter.write` внутри открывается через `withDomainEvents`, а не через `prisma.$transaction`**
  — даже без доменных событий. Это единственная точка «после коммита»: доменные события, `audit.committed`, `poke()`
  диспетчера SSE ([ADR-0006](docs/adr/0006-poke-in-with-domain-events.md)). Прямой `$transaction` с `audit.write` —
  ошибка ревью.
- Внутри транзакции — только БД: `Bun.password`, шифрование, HWID, HTTP — до неё. `P2002`/`P2003` ловить вокруг
  всей `withDomainEvents`.

## Клиент

- Серверные данные — только через TanStack Query. Никаких `useEffect` + `fetch`.
- SSE обновляет данные **только через `invalidateQueries`** (`SSE_INVALIDATION_MAP`), не `setQueryData`. Исключение —
  поток мониторинга сервера: в нём сами данные, без GET-запроса ([ADR-0028](docs/adr/0028-system-metrics-stream.md)).
- Права — `<PermissionGate>` / `usePermission`. Клиентская проверка — UX, а не безопасность.
- Компоненты — Mantine. Свои стили — только когда Mantine не покрывает.

### Дизайн «Рефлекс 2026» — обязателен для любого UI ([DESIGN.md](docs/ui/DESIGN.md))

- **Mantine-first**: вид задаёт тема ([`lib/theme.ts`](packages/client/src/lib/theme.ts)) — палитра
  `brand`/`gray`/`dark`, `defaultProps`, `classNames`; доводка — классами `rx-*` в
  [`styles/theme.css`](packages/client/src/styles/theme.css). Никаких селекторов на `.m_*`/`.mantine-*`, хексов в
  компонентах и `color="blue"` (акцент — `brand`).
- **Кирпичи**: экран начинается с `PageHeader`; пусто — `EmptyBlock`; «назад» — `BackButton`; до входа —
  `AuthLayout`; иконки — только из `components/icons.tsx`; новый раздел — строка в `nav-items.ts`.
- **Таблица — карточка**: широкая — в `Table.ScrollContainer type="native"`; действия в строке — `compact-sm` +
  `subtle`, справа; сортировка — `rx-sort`.
- **Кнопки**: одна `filled` на экран, остальные `default`/`subtle`; опасные — `red`.
- **Проверка**: светлая + тёмная тема + ширина ~390 px, скриншоты смотреть через `Read`.

## Тесты

- Тесты — на своих базах, не в базе разработки ([ADR-0037](docs/adr/0037-fast-isolated-test-databases.md)). Один раз:
  `docker compose -f docker-compose.test.yml up -d --wait`.
- **Во время работы** — `bun run test -- packages/server/src/modules/<модуль>` (секунды). **Перед отметкой шага** —
  `bun run test` (~1–2 мин, всё кроме load, с порогом покрытия). Шаг не считается сделанным при красных тестах или
  покрытии ниже порога; порог не опускать — дописать тест.
- Замер скорости — только в `*.load.spec.ts`, запуск `bun run test:load` (база с диском и настройками Pi). В
  `bun run test` не входит: нужен на шагах [GATE] и шагах, меняющих запросы отчётов, журнала, списков,
  синхронизацию или приём событий; CI гоняет всегда.
- Unit — на чистую логику. Integration — на инварианты БД через реальную тестовую БД, **Prisma не мокать**.
- Каждое правило целостности из плана — отдельный именованный тест.
- **Тест с БД берёт свою базу** — копию шаблона с миграциями (`createIsolatedPrisma` / `createE2eApp` /
  `createE2eDatabase`); load-спек — с `{ durable: true }`. `DATABASE_URL` в тестах — тестовый сервер, не `.env`.
- **Ожидаемая ошибка — только `expectRejects(() => …)`** ([testing/expect-rejects.ts](packages/server/src/testing/expect-rejects.ts)).
  `.rejects` не принимает `PrismaPromise`; `expect(async () => …).toThrow()` роняет Bun 1.4.2 (зависание,
  `worker crashed: exit code 3`). Вместо `.not.toThrow()` — просто `await`.

## Визуальная проверка UI

Для шагов **[UI]**: `bun run dev` в отдельном терминале, затем `bun run ui:check [-- --route /x]`. Скриншоты в
`.ui-check/` — **открыть через `Read`**; вывод `No console errors or failed API calls.` — часть проверки. Это не
e2e-тесты: `*.spec.ts` на Playwright не писать; сложный сценарий — разовый скрипт во временном каталоге по образцу
`scripts/ui-check.ts`, не коммитить. Подробности и лимит входов — [DEV_GUIDE](docs/DEV_GUIDE.md#визуальная-проверка-ui).

## Команды

```bash
docker compose up -d && bun run dev:setup   # postgres + активация + admin/admin123 (один раз)
bun run dev                                 # сервер :3000 + клиент :5173
docker compose -f docker-compose.test.yml up -d --wait   # базы для тестов (один раз)
bun run test [-- <пути>]                    # тесты без load; с путями — только они
bun run test:load                           # замеры скорости: [GATE] и шаги о скорости
bun run typecheck
cd packages/server && bunx --bun prisma migrate dev --name <имя>   # Prisma — ВСЕГДА --bun и из packages/server
```

## Ловушки (полный список — [DEV_GUIDE](docs/DEV_GUIDE.md#известные-ловушки))

- `bunx prisma` без `--bun` выполняется под Node. Всегда `bunx --bun prisma`.
- Установка браузера Playwright — наоборот, только под Node: `bun run ui:browser`.
- `localhost` в `DATABASE_URL` может не резолвиться (порт только на IPv6) — `127.0.0.1`.
- Опции декораторов в корневом `tsconfig.json` нельзя удалять (ADR-0002).
- Том Postgres 18 — `/var/lib/postgresql`, не `/data` (ADR-0004).
- `URL.pathname` на Windows даёт `/D:/...` — `fileURLToPath`.
- `&` в npm-скриптах не работает — `bun run --parallel a b`.
- `dev:server` запускается из корня, иначе правки `shared` не перезапускают сервер.
- `ui:check` на залогиненной странице: никакого `waitUntil: 'networkidle'` — SSE держит сеть открытой.
- `bun test --version` не печатает версию, а гоняет все тесты, включая load. Версия — `bun --version`.

## Устройства (этап 2)

Модуль — [docs/modules/devices.md](docs/modules/devices.md) (структура, API, **ловушки терминала**); профиль
терминала iFlow F-KD-3323PMC — [ADR-0011](docs/adr/0011-device-profile-iflow-f-kd-3323pmc.md); образцы ответов —
[docs/iflow/recon/](docs/iflow/recon/F-KD-3323PMC-V4.48.40/README.md).

1. Тела запросов и ответов ISAPI, заголовок `Authorization`, пароль устройства и пин не логируются и не попадают в
   ошибки. Ответ `UserInfo/Search` содержит пины **открытым текстом** — это тоже тело.
2. К устройству — только через драйвер и очередь устройства (`DeviceLane`); никакого `fetch` к терминалу из сервисов.
3. Сервис сотрудников, групп и расписаний устройство не вызывает: изменение в БД → `audit.committed` → сверка.
4. Любая работа с устройством — вне транзакции БД.
5. Лимиты и форматы устройства — из `device_capabilities`, не константами.
6. Журнал `events` неизменяем: только `INSERT` (события терминала — с `type IS NULL`, ADR-0023).
7. События пишутся только через курсор `AcsEvent`; поток — только сигнал.
8. Триггеры и функции БД не используются: логика — в коде сервиса.
9. Фоновая работа с устройствами в тестах выключена; тест, которому нужно устройство, поднимает своё фейковое
   (`startFakeIsapiDevice`) на порту 0 и останавливает его в `afterAll`.
10. Спорное поведение терминала не угадывается: проверяется скриптом разведки, образец кладётся в `docs/iflow/recon/`.
11. **Датчик двери: НЗ → `alwaysOpen`, НО → `alwaysClose` — наоборот, чем у кнопки и замка. НЕ «ИСПРАВЛЯТЬ».**
    Проверено заказчиком на живом терминале (шаг 139, разведка В21): иначе замкнутый геркон — «взлом», замок
    закрывается при открытии двери, проход «по датчику» не засчитывается. `devices/settings/door-contacts.ts`.

Живой терминал — только в шагах [GATE] и только скриптом разведки (`devices/cli/isapi-recon.ts read|behavior` —
только чтение; остальные команды меняют терминал). Адрес и пароль — в локальном `.env` (`DEVICE_RECON_*`).

## Целевое железо

Orange/Raspberry Pi, 4 GB RAM (поддерживаются и 1–2 GB: профиль памяти выбирается по объёму платы при запуске —
[ADR-0039](docs/adr/0039-memory-profile-by-board.md); числа — только в `common/memory-profile/memory-profile.ts`),
SD-карта. **SD изнашивается от записи** — это причина решений:

- Не логируй в файл на каждый запрос (логи — stdout → journald).
- Не пиши в БД то, что можно не писать (состояние связи, троттлинг, журнал обмена — в памяти).
- Массовые операции — батчами, а не построчно.

Сервер работает **вне Docker** (в Docker только Postgres): ему нужен прямой доступ к `/proc` и `/sys` для HWID.
