# Руководство разработчика

Запуск, тесты, миграции, проверка UI, переменные окружения. Правила кода — [PATTERNS](PATTERNS.md) и
[AGENTS.md](../AGENTS.md).

## Требования

- Bun 1.4.2 (точно эта версия: под неё подобраны обходы ловушек ниже)
- Docker (только для PostgreSQL 18)
- Windows или Linux; HWID на Windows — подмена из файла (`DEV_HWID_FILE`)
- Превью фото и лицо для терминала делает встроенный `Bun.Image` — ставить ничего не нужно (ADR-0010)

## Первый запуск

```bash
bun install
cp .env.example .env                 # заполнить PIN_MASTER_KEY: openssl rand -base64 32
docker compose up -d                 # postgres 18 на 127.0.0.1:5432
docker compose -f docker-compose.test.yml up -d --wait   # базы для тестов: 5433 (в памяти), 5434 (load)
cd packages/server && bunx --bun prisma migrate dev && cd ../..
bun run dev:setup                    # prisma generate + dev-активация + админ admin/admin123
bun run dev                          # сервер :3000 + клиент :5173 (в отдельном терминале)
```

Клиент: https://localhost:5173 · API: http://localhost:3000/api (в разработке Vite проксирует `/api`).

Клиент — по HTTPS (шаг 229): микрофон и звук окна разговора браузер даёт только в защищённом контексте, а с
телефона в сети страница открывается по `https://<IP компьютера>:5173`. Сертификат самоподписанный, как у изделия:
`packages/client/dev-tls.ts` выпускает его `openssl` (в Git Bash есть) в `.cache/dev-tls/` на `localhost`, имя
компьютера и текущие IPv4 и пересоздаёт, когда адреса сменились. При первом входе браузер предупредит —
«Дополнительно» → «Перейти». Нет `openssl` — клиент поднимается по HTTP с предупреждением в консоли.

## Команды

| Команда | Что делает |
|---|---|
| `bun run dev` | Сервер (`bun --watch`, из корня — чтобы следить и за `shared`) + клиент (Vite, `--host`) |
| `bun run dev:server` / `dev:client` | По отдельности |
| Ctrl+C | Аккуратная остановка (как `SIGTERM` от systemd): хуки модулей, очереди устройств, БД; не дольше 20 с. Повторный Ctrl+C — выход сразу |
| `bun run dev:setup` | `prisma generate` + `license/cli/dev-activate.ts` (только development) |
| `bun run test` | Всё, кроме замеров скорости: потоки по ядрам (не больше 8), покрытие и его порог (`scripts/test.ts`) |
| `bun run test -- <пути…>` | Только эти файлы или каталоги, без порога покрытия — во время работы над шагом |
| `bun run test:load` / `test:all` | Замеры скорости (`*.load.spec.ts`, по одному файлу) / оба подряд |
| `bun run step:check` | **Проверка шага одной командой** (`scripts/step-check.ts`): типы, русские строки вне словарей, ссылки в документах, полный прогон тестов с порогом покрытия. Печатает строку на проверку и подробности только упавшей. `-- <пути…>` — тесты только этих каталогов; `-- --quick` — без тестов; `-- --load` — плюс замеры |
| `bun run typecheck` | `tsc --noEmit` во всех пакетах |
| `bun run docs:check` | Ссылки в документах (`scripts/check-doc-links.ts`): все `*.md`, кроме `node_modules` и `docs/plan/archive/`, и ссылки на `docs/…md#якорь` в `.ts`/`.tsx` — файл существует, якорь совпадает с заголовком по правилам GitHub; битые — «файл:строка → что не найдено» и выход 1 |
| `bun run build` | Сборка клиента + предсжатие gzip (`scripts/precompress-client.ts`; nginx — `gzip_static`) |
| `bun run ui:check` | Войти в браузере (Playwright) и снять скриншот в `.ui-check/` |
| `bun run ui:unlock` | Сбросить лимит попыток входа (`LoginAttempt`), затем перезапустить `dev` |
| `bun run ui:browser` | Установить Chromium для Playwright (под Node, см. ловушки) |
| `bun run dev:devices` | Фейковые терминалы на `127.0.0.1:18101…` — экраны устройств, пульта, журнала без железа (см. ниже) |

## Терминалы без железа

`bun run dev:devices [-- --count 4 --interval 10]` поднимает фейковые терминалы — тот же фейк, что в тестах
(`testing/fake-isapi-device.ts`, профиль F-KD-3323PMC) — и печатает адреса, логин и пароль. Сервер по умолчанию
не подключается к loopback: в `.env` разработки добавьте `127.0.0.0/8` в `DEVICE_ALLOWED_NETWORKS`. Фейки отвечают
по HTTP на портах из вывода, а мастер добавления (шаг 225) подключает только по HTTPS к стандартному порту, поэтому
через интерфейс их не добавить (в поиске они видны). Для мастера целиком — фейк с `tls: createSelfSignedCertificate()` на
`127.0.0.1:443` (разовый скрипт; на Windows порт 443 открывается без прав администратора). Раз в `--interval` секунд
случайный терминал пишет событие: проход по лицу записанного в него сотрудника или отказ «лицо не распознано».
Состояние фейков — в памяти; после перезапуска скрипта сервер сам перезальёт людей.

Поиск в сети (шаг 222): `bun run dev:devices -- --sadp` — фейки отвечают и на поиск SADP dev-сервера, плюс
неактивированный (только в поиске). Ответчик занимает UDP `37020` — с запущенной SADP Tool не стартует. Windows при
первом поиске спросит разрешение файрвола для `bun.exe` — разрешить в частной сети, иначе ответы живых терминалов не
дойдут.

Видео и разговор (шаг 177): у каждого фейка свой RTSP-сервер с тестовой таблицей 640×360 по кругу
(`packages/server/src/testing/assets/test-pattern.h264`, как пересобрать — README рядом), порт RTSP фейк сообщает в
`Security/adminAccesses`. Карточка устройства → «Видео и разговор» → «Открыть» показывает картинку; «Говорить» на
`localhost` спросит микрофон, голос фейк принимает и выбрасывает. Скрипт `ui:check` идёт встроенным Chromium
Playwright; разовой проверке окна с микрофоном нужны флаги `--use-fake-ui-for-media-stream
--use-fake-device-for-media-stream` и `permissions: ['microphone']`.

Звонок «Центр» (шаг 179): в консоли `dev:devices` команда `ring 1` — посетитель нажал «Центр» на первом фейке,
`cancel 1` — ушёл. Звонок придёт адресатам номера «Центра» (справочник номеров домофона, «Кнопка „Центр“ на терминалах
звонит на»). Фейк должен быть подключён к dev-серверу и принят; без мастера (HTTP-фейк он не подключит) — карточка
устройства → подключение, затем `adoption_state = 'adopted'` в базе разработки. Из скрипта команды подаются через
файл: `tail -f cmds.txt | bun run dev:devices`, затем `echo "ring 1" >> cmds.txt`. Набор номера (SIP) фейк
`dev:devices` не умеет — только тестовый `testing/fake-sip-terminal.ts`.

## Telegram-бот

Тесты ходят в фейк (`testing/fake-telegram.ts`), настоящий бот — только руками:

1. В Telegram открыть [@BotFather](https://t.me/BotFather) → `/newbot` → имя и `username` (оканчивается на `bot`) →
   скопировать токен вида `123456789:AAE…`. Токен — секрет: не в чат, не в репозиторий, не в `.env`.
2. `bun run dev`, войти администратором, сохранить токен: `PUT /api/telegram/bot` `{ "token": "…", "enabled": true }`
   (экран «Рассылки» — шаг 161). Сервер проверит его `getMe` и ответит `botUsername` и `status: "ok"`;
   `POST /api/telegram/bot/check` — проверка связи заново.
3. Telegram недоступен из сети объекта — `"proxyUrl": "http://логин:пароль@host:port"` (HTTP или HTTPS-прокси).
4. Получатель: `POST /api/notification-recipients/telegram` `{ "name": "Я", "kind": "private" }` → в ответе
   `link.url` — открыть в Telegram, нажать «Start» → получатель `pendingConfirm` →
   `POST /api/notification-recipients/<id>/telegram-confirm` → в чат придёт «Чат подключён». Опрос бота идёт в dev-сервере
   сам; два сервера с одним токеном мешают друг другу (Telegram отвечает 409 — в логе одна строка).

Токен хранится зашифрованным ключом от `PIN_MASTER_KEY`: сменили ключ или восстановили базу без `.env` — статус
`keyMismatch`, токен вводится заново. Отозвать токен — `/revoke` у @BotFather.

## Почта (SMTP)

Тесты ходят в фейк (`testing/fake-smtp.ts`), настоящий ящик — только руками:

1. Ящик для рассылки (лучше отдельный, на домене организации). Яндекс: «Безопасность» → «Пароли приложений» →
   «Почта» — пароль приложения; в настройках почты включить «Разрешить доступ по IMAP/SMTP… с помощью паролей
   приложений». Mail.ru: «Безопасность» → «Пароли для внешних приложений». Обычный пароль от ящика сервер не примет
   (535 → `mail.authFailed`). Пароль — секрет: не в чат, не в репозиторий, не в `.env`.
2. `bun run dev`, войти администратором и сохранить (экран — шаг 171):
   `PUT /api/mail/settings` `{ "host": "smtp.yandex.ru", "port": 465, "security": "tls", "allowSelfSigned": false,
   "username": "ящик@yandex.ru", "password": "…", "fromAddress": "ящик@yandex.ru", "enabled": true }`
   (Mail.ru — `smtp.mail.ru`, 465). Сервер войдёт на SMTP до сохранения; `fromAddress` должен совпадать с ящиком —
   иначе Яндекс отклонит письмо (553 на `MAIL FROM`).
3. `POST /api/mail/settings/test` `{ "to": "свой@адрес" }` → 202 и письмо «Проверка почты СКУД «Рефлекс»» во
   «Входящих» (или «Спаме» — SPF/DKIM обеспечивает почтовый сервер отправителя). Не больше 5 в час.
4. Корпоративный релей без шифрования — `"security": "none"`, только адрес в частной сети; самоподписанный
   сертификат — `"allowSelfSigned": true`.

Пароль хранится зашифрованным ключом от `PIN_MASTER_KEY`: сменили ключ — статус `keyMismatch`, пароль вводится заново.

## CI

`.github/workflows/ci.yml` — на каждый PR и пуш в `main`: Bun 1.4.2, `prisma generate`, тестовые базы
(`docker-compose.test.yml`, те же, что у разработчика), `typecheck`, проверка русских строк в клиенте, `shellcheck`
скриптов устройства, `bun run test` (с порогом покрытия), `bun run test:load`, сборка, `bun audit` (не блокирует:
обновление зависимостей — решение человека). Тесты не зависят от `.env` и `.hwid.dev.json` рабочей копии: отпечаток —
`testing/test-hwid.json`, настройки — `createTestAppConfig`, обязательные переменные для проверки `ConfigModule` и
адреса тестовых баз — preload `testing/test-env.ts` (`bunfig.toml`). Проверить локально: `mv .env .env.off`,
`bun run test`.

## Prisma

Всегда из `packages/server` и всегда с `--bun`:

```bash
cd packages/server
bunx --bun prisma migrate dev --name <имя>   # только так меняется схема; db push — никогда
bunx --bun prisma generate                   # клиент генерируется в packages/server/generated/prisma
bunx --bun prisma studio
```

- Не `bunx prisma@latest`: `latest` указывает на RC 8.x.
- Таблица `events` партиционирована ручным SQL. Если `migrate dev` предлагает пересоздать `events` или удалить
  частичные индексы — **остановись**, читай [ADR-0008](adr/0008-events-partitioning.md) и правь SQL миграции руками.
- CHECK и частичные индексы пишутся в `migration.sql` руками: Prisma их не генерирует.

## Тесты

| Вид | Где | Правило |
|---|---|---|
| Unit | `*.spec.ts` рядом с кодом | Чистая логика, без БД |
| Integration | `*.spec.ts` / `*.integration.spec.ts` | Реальная БД, Prisma не мокать |
| e2e | `*.e2e.spec.ts` | `createE2eApp(label)` из `testing/e2e-app.ts`: своя база, активация, суперадмин |
| Замер скорости | только `*.load.spec.ts` | `bun run test:load`, по одному файлу; база — `{ durable: true }` |

### Тестовые базы ([ADR-0037](adr/0037-fast-isolated-test-databases.md))

Тесты не ходят в базу разработки. Один раз:

```bash
docker compose -f docker-compose.test.yml up -d --wait
```

| Сервер | Адрес (переменная) | Для чего |
|---|---|---|
| `postgres-test` | `127.0.0.1:5433` (`TEST_DATABASE_URL`) | unit, integration, e2e. В памяти, без `fsync`: после перезапуска Docker пуст, шаблон пересоберётся сам (~2 с) |
| `postgres-load` | `127.0.0.1:5434` (`TEST_LOAD_DATABASE_URL`) | `*.load.spec.ts`: запись на диск, настройки Postgres устройства (`postgresql.pi.conf`) |

- Каждый файл с БД получает **свою базу** — копию шаблона `reflex_tpl_<отпечаток миграций>`, который строит
  `prisma migrate deploy` (`testing/e2e-database.ts`): `createIsolatedPrisma` / `createE2eApp` / `createE2eDatabase`.
  Новая миграция — новый шаблон сам, без команды. Копия — ~0,1 с; файлы идут в несколько потоков и друг друга не видят.
- `DATABASE_URL` в тестах всегда указывает на тестовый сервер (preload), а не на базу из `.env`.
- Базы прерванных прогонов (`reflex_t_<время>_…`) удаляет `bun run test` через 6 часов.
- Load-спек просит базу с диском явно: `createE2eApp(label, { durable: true })`. На базе в памяти замер был бы
  нечестным.

### Когда что запускать

- Во время работы — `bun run test -- packages/server/src/modules/<модуль>` (секунды).
- Перед отметкой шага — `bun run test` (~1–2 мин). Красный при упавшем тесте **и** при покрытии ниже порога
  (`COVERAGE_THRESHOLDS` в `scripts/test.ts`, отчёт — `coverage/lcov.info`). Порог не опускать ради шага —
  дописать тест.
- `bun run test:load` — шаги [GATE] и шаги, которые меняют запросы отчётов, журнала, списков, синхронизацию или
  приём событий. В CI — на каждый пуш.
- Потоков — `min(8, ядра)`; другое число — `TEST_PARALLEL=4 bun run test`.
- «Не должно упасть» — просто `await`, без `.not.toThrow()`. События терминала в тесте — фильтр `type: null`
  (журнал `events` один на аудит и терминалы, ADR-0023).
- Ожидаемая ошибка — только `expectRejects(() => …)` (`testing/expect-rejects.ts`). `.rejects` и
  `expect(async…).toThrow()` не работают (см. ловушки).
- Фон устройств в тестах выключен; нужен терминал — поднимай `startFakeIsapiDevice()` (`testing/fake-isapi-device.ts`)
  на порту 0 и останавливай в `afterAll`. Планировщик тестируется на `InMemoryDriver`.
- Каждое правило целостности — отдельный именованный тест.
- Голый `bun test <файл>` работает (шаблон готовит preload), но без `--timeout` у тестов и хуков 5 с —
  тяжёлому e2e может не хватить. Надёжнее `bun run test -- <файл>`.

## Визуальная проверка UI

Нужен запущенный `bun run dev` и активированная система (`dev:setup`).

```bash
bun run ui:check                                   # войти и снять главную
bun run ui:check -- --route /sessions              # другой маршрут
bun run ui:check -- --login operator --password x  # другой пользователь
bun run ui:check -- --headed                       # видимый браузер
```

- Скриншоты в `.ui-check/` — **смотреть через `Read`**. Проверять светлую и тёмную тему и ширину ~390 px.
- Вывод `No console errors or failed API calls.` — часть результата.
- Это не e2e-тесты: `*.spec.ts` на Playwright не пишутся. Сложный сценарий — разовый скрипт во временном
  каталоге по образцу `scripts/ui-check.ts`, не в репозиторий.
- Лимит входов в development — 50 в минуту; упёрлись — подождать минуту или `ui:unlock` + перезапуск `dev`.

## Переменные окружения

Проверяются Zod при старте (`packages/server/src/config/env.schema.ts`); ошибка — сразу и обо всех переменных.
Для разработки — [`.env.example`](../.env.example). Для сборки образа заранее проверь наличие локальных шаблонов
`deploy/production.env` и `deploy/postgres.env` (оба игнорируются Git). См. [подготовку устройства](production.md).

| Переменная | Формат / умолчание | Назначение |
|---|---|---|
| `NODE_ENV` | `development` \| `test` \| `production`, умолч. `development` | В production подмена HWID запрещена, лимит входов строгий |
| `HOST` / `PORT` | умолч. `127.0.0.1` / `3000` | Снаружи сервер доступен только через nginx / Vite |
| `DATABASE_URL` | `postgresql://user:pass@127.0.0.1:5432/reflex?schema=public` — **обязательна** | `127.0.0.1`, не `localhost` |
| `TEST_DATABASE_URL` / `TEST_LOAD_DATABASE_URL` | умолч. `postgresql://reflex:reflex@127.0.0.1:5433/postgres` / `…:5434/postgres` | Только тесты: серверы `docker-compose.test.yml` (служебная база `postgres`) |
| `TEST_PARALLEL` | число, умолч. `min(8, ядра)` | Только `bun run test`: потоков `bun test` |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` / `POSTGRES_PORT` | строки | Читает только `docker compose`. На устройстве — не в `.env`, а в `/etc/reflex/postgres.env` (root 600): приложение ходит ролью `DB_APP_USER` |
| `DB_APP_USER` | умолч. пусто; на устройстве `reflex_app` | Роль приложения в базе — для скриптов восстановления (владелец таблиц); сервер не читает |
| `ALLOWED_ORIGINS` | CSV origin'ов | Origin для CSRF сверх собственного Host |
| `PUBLIC_BASE_URL` | `https://хост[:порт]` без пути, умолч. пусто | Куда ведёт QR-код PDF-документа (`<адрес>/verify/<номер>`). Пусто — Origin запроса выгрузки; рассылка по расписанию тогда кладёт в QR только номер |
| `PIN_MASTER_KEY` | base64 от **32** байт — **обязательна** | Шифрует пины и пароли устройств, из него же — ключ подписи документов отчётов. Свой на каждом сервере, входит в бэкап, после ввода пинов не меняется |
| `LICENSE_PUBLIC_KEY` | base64 публичного Ed25519, умолч. пусто | Проверка лицензий. Приватный ключ — только у вендора |
| `DEV_HWID_FILE` | путь, обычно `.hwid.dev.json` | Подмена HWID; в production игнорируется |
| `PHOTO_STORAGE_DIR` | путь, умолч. `data/photos` | Фото сотрудников |
| `PHOTO_X_ACCEL_PREFIX` | напр. `/_photos/`, умолч. пусто | Пусто — сервер отдаёт фото сам |
| `DEVICE_WORKERS_ENABLED` | `true`/`false`, умолч. `true` | Фоновая работа с терминалами |
| `DEVICE_DEBUG` | `true`/`false`, умолч. `false` | Строка лога на каждый запрос к устройству (без тел) |
| `DEVICE_CLOCK_TRUST` | `auto` \| `trusted` \| `never`, умолч. `auto` | Можно ли ставить время терминалам по часам сервера |
| `DEVICE_ALLOWED_NETWORKS` | CSV CIDR, умолч. частные сети | Куда серверу можно подключаться как к устройству |
| `PASSAGE_PHOTOS_DIR` | путь, умолч. `data/passage-photos` | Кадры проходов |
| `PASSAGE_PHOTOS_RETENTION_DAYS` | целое ≥ 0, без умолчания | **Устарело** (ADR-0047, п. 2): только первый запуск — переносится в `storage_settings`, если в 7…1095. Дальше срок — на экране «Система → Хранение», расхождение — строка лога при запуске |
| `REPORT_ORIGINALS_DIR` | путь, умолч. `data/report-originals` | Зашифрованные оригиналы документов отчётов (ADR-0041) |
| `REPORT_ORIGINALS_RETENTION_DAYS` | целое ≥ 0, без умолчания | **Устарело**, как выше: `0` или 30…3650 |
| `INTERCOM_ENABLED` | `true`/`false`, умолч. `false` | Домофония целиком ([ADR-0052](adr/0052-intercom-hidden-by-default.md)): выключена — порты SIP и RTP не заняты, маршруты домофонии 404, экраны скрыты. **Работаете над домофонией — поставьте `true` в своём `.env`** и перезапустите сервер; в тестах она включена (`createTestAppConfig`) |
| `INTERCOM_SNAPSHOTS_DIR` | путь, умолч. `data/intercom-snapshots` | Снимки звонящего у пропущенных вызовов домофона (шаг 217) |
| `INTERCOM_SNAPSHOT_RETENTION_DAYS` | целое ≥ 0, без умолчания | **Устарело**, как выше: 7…1095 (`0` больше не выключает снимки) |
| `BACKUP_STATUS_FILE` | путь, умолч. пусто; на устройстве `data/backup-status.json` | Итог резервного копирования для health и раздела «Система»; пусто — копии не ведутся (разработка) |
| `DEVICE_RECON_HOST` / `_LOGIN` / `_PASSWORD` / `_SCHEME` | строки; порт — стандартный для схемы | Только скрипт разведки `devices/cli/isapi-recon.ts`; сервер не читает |

## CLI-инструменты

| Скрипт | Назначение |
|---|---|
| `server/src/modules/license/cli/dev-activate.ts` | Активация в разработке (через `dev:setup`) |
| `license/cli/keygen.ts` | Пара ключей вендора — один раз ([licensing.md](licensing.md)) |
| `license/cli/issue.ts` | Выпуск ключа по отпечатку |
| `license/cli/install-license.ts`, `vendor-server.ts` | Фабричная активация партии; `vendor-server` выпускает только по токену участка ([production.md](production.md)) |
| `license/cli/setup-code.ts` | Новый код первичной настройки, пока администратор не создан |
| `users/cli/reset-password.ts` | Сброс пароля оператора с консоли устройства, сеансы закрываются ([production.md](production.md#забытый-пароль-и-потерянный-код-настройки)) |
| `deploy/backup/`, `deploy/update/`, `deploy/release/` | Резервные копии, обновление с откатом, сборка подписанного выпуска ([production.md, «Эксплуатация»](production.md#эксплуатация)); проверять `shellcheck -S warning` |
| `common/rate-limit/cli/reset-attempts.ts` | `ui:unlock` |
| `modules/devices/cli/isapi-recon.ts` | Разведка живого терминала: `read`, `behavior` — только чтение; остальные команды меняют терминал |

## Известные ловушки

| Симптом | Причина / решение |
|---|---|
| Prisma ведёт себя странно, ошибки модулей | `bunx prisma` без `--bun` запускает Node. Всегда `bunx --bun prisma` |
| Упал `events-archive-structure.integration.spec.ts` | Колонка (CHECK, индекс) в `events` — та же в `events_archive`, той же миграцией; CHECK — с тем же именем, что у `events` (ADR-0047, п. 7; ADR-0008) |
| `bunx --bun playwright install` уходит в `git clone` | Установщик только под Node: `bun run ui:browser` |
| `await expect(prisma.x.create()).rejects` не ловит | `PrismaPromise` — не настоящий Promise. `expectRejects` |
| `bun run test` виснет / `worker crashed: exit code 3` / Segfault | `expect(async () => …).toThrow()` роняет Bun 1.4.2 после нескольких отказов Prisma. `expectRejects` |
| `bun test --version` гоняет все тесты (включая load) | Это не флаг версии для `bun test`. Версия — `bun --version` |
| `Test database is not reachable at 127.0.0.1:5433` | Не запущены тестовые базы: `docker compose -f docker-compose.test.yml up -d --wait` |
| `P1001 Can't reach database server` при `healthy` контейнере | Docker пробросил порт только на IPv6. `127.0.0.1` в `DATABASE_URL` |
| `TypeError: … 'descriptor.value'` при запуске из корня | Удалены опции декораторов из корневого `tsconfig.json` ([ADR-0002](adr/0002-bun-nestjs-decorators.md)) |
| Контейнер Postgres перезапускается по кругу | Том PG 18 — `/var/lib/postgresql`, не `/data` ([ADR-0004](adr/0004-postgres-18-volume-layout.md)) |
| Путь вида `/D:/…` | `URL.pathname` на Windows; использовать `fileURLToPath` (так читаются шрифты PDF — `reports/pdf/pdf-fonts.ts`) |
| В PDF пропадают буквы (пробелы вместо «о», «д», «е») | Шрифт `unhinted` из релиза Noto: глифы нечётной длины, `@pdf-lib/fontkit` 1.1.1 портит подмножество. Шрифты PDF — только `hinted/ttf` из `packages/server/assets/fonts/` (там README); тест «подмножество шрифта в PDF цело» ловит |
| PDF собирается десятки секунд | `page.drawText` и `fontkit.layout` (shaping) на каждую ячейку. Рисовать через `PageDrawer` и `plainFontkit` (`modules/reports/pdf/`), замер — `report-pdf.load.spec.ts` |
| `Background commands "&" are not supported yet` | В скриптах `bun run --parallel a b` вместо `&` |
| Правки в `shared` не перезапускают сервер | `dev:server` должен запускаться из корня, не через `--filter` |
| `upsert` строки настроек падает на CHECK, хотя строка уже верная | Prisma делает upsert через `INSERT … ON CONFLICT`, а Postgres проверяет CHECK вставляемой строки до конфликта (`telegram_bot_enabled_needs_token`). Для таблиц с CHECK между колонками — `findUnique` + `update`/`create` |
| `ui:check` висит 30 с (`networkidle`) | Открытый SSE не даёт сети «затихнуть»; ждать `load` + пауза |
| Логин в `ui:check` отказывает | Лимит входов; подождать минуту или `ui:unlock` + перезапуск |
| Миграция `access_by_zones` (шаг 137) упала на PK `access_group_zones_pkey` | В группе две двери одной зоны с разными расписаниями: после переноса у пары «группа, зона» одно расписание. Миграция в явной транзакции — база осталась как была. Найти конфликт запросом ниже, развести двери по разным зонам (экран «Территории») и повторить |

Поиск конфликта для миграции `access_by_zones`:

```sql
SELECT g.name AS "группа", t.name AS "зона", string_agg(DISTINCT s.name, ', ') AS "расписания"
FROM access_group_items i JOIN devices d ON d.id = i.device_id
JOIN territories t ON t.id = d.territory_id JOIN access_groups g ON g.id = i.access_group_id
JOIN schedules s ON s.id = i.schedule_id
GROUP BY g.name, t.name HAVING count(DISTINCT i.schedule_id) > 1;
```

`prisma migrate dev` для миграции, удаляющей непустую таблицу, в неинтерактивном терминале отказывает
(«non-interactive»). SQL — `prisma migrate diff --from-schema <старая схема> --to-schema prisma/schema.prisma --script`,
папку миграции — руками, затем `migrate dev` применяет её. Prisma выполняет `migration.sql` без общей транзакции:
скрипт из нескольких шагов переноса данных оборачивать в `BEGIN; … COMMIT;`.

Ловушки терминала (401 без `WWW-Authenticate`, врущий `Content-Type`, `badJsonContent`, сортировка `AcsEvent`) —
в [modules/devices.md](modules/devices/terminal-traps.md#ловушки-терминала).

## Развёртывание

Целевая схема: Postgres в Docker (`127.0.0.1:5432`), сервер — systemd `reflex-server.service` (`bun
packages/server/src/main.ts`, `SIGTERM`, до 30 с на остановку), nginx — TLS, статика, `/api`, `/_photos/`.
Файлы — `deploy/`, подготовка партии — [production.md](production.md). Инструкция установщика и обновления ПО —
шаги 84 и 128.

### Платы: стенд, выпуск, серия — [BOARDS.md](BOARDS.md)

```bash
bun run board root@<IP>                                   # стенд: рабочая копия как есть; дальше — bun run board
bun run release [patch|minor|major|X.Y.Z]                 # выпуск: тесты, CHANGELOG, коммит, тег, пакет, push
bun run board:factory root@<IP> --customer "…"            # изделие заказчику из последнего выпуска
```

Устройство: `deploy/dev/deploy-board.sh` (ПК) → `deploy/dev/board-install.sh` (плата) → `build-image.sh` +
`provision.sh` или `reflex-update.sh`; выпуск — `deploy/release/release.sh` → `build-release.sh`. На Windows
`bun run` зовёт bash из Git for Windows (`scripts/bash.ts`): `bash` в PATH там часто WSL. Лицензия выдаётся
`vendor-server.ts` на ПК через `ssh -R`. Фаервол установленной платы пускает не больше 6 SSH-подключений за 30 с
(`ufw limit`), а `ControlMaster` у ssh из Git for Windows не работает — `deploy-board.sh` разносит подключения
на 8 с.
