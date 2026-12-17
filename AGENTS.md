# СКУД «Рефлекс» — соглашения проекта

Система контроля и управления доступом. Bun-монорепозиторий: NestJS-сервер, React-клиент, общий пакет `shared`.
Сервер на Orange/Raspberry Pi управляет терминалами распознавания лиц по ISAPI.

**Правила каталогов** — прочитать, если трогаешь их код:
[packages/server/AGENTS.md](packages/server/AGENTS.md) (сервер, база данных, тесты) ·
[packages/client/AGENTS.md](packages/client/AGENTS.md) (клиент, тексты, дизайн, проверка UI) ·
[modules/devices/AGENTS.md](packages/server/src/modules/devices/AGENTS.md) (всё, что говорит с терминалом, включая
`intercom`).

## Документы

| Задача | Документ |
|---|---|
| Текущий этап, статус шагов | [PROGRESS.md](docs/plan/PROGRESS.md) → план этапа [stage7-launch.md](docs/plan/stage7-launch.md) |
| Задание шага | `docs/plan/steps/NNN-*.md` (шаги 85–129 — раздел «Шаги» в [stage2-devices.md](docs/plan/stage2-devices.md#шаги)) |
| Как выполнять шаг, как запускать агентов | [AGENTS.md](docs/plan/AGENTS.md) (агенту) · [WORKFLOW.md](docs/plan/WORKFLOW.md) (человеку) |
| Правила агентной работы и границы полномочий | [OPERATING_RULES.md](docs/engineering/agent-harness/OPERATING_RULES.md) |
| Skills и Superpowers | [SKILLS.md](docs/engineering/agent-harness/SKILLS.md) |
| Как устроена система | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Модуль, который трогаешь | оглавление `docs/modules/<модуль>.md` ([список](docs/modules/)), затем нужная часть |
| Таблицы, ограничения БД | [DATA_MODEL.md](docs/DATA_MODEL.md) + `packages/server/prisma/schema.prisma` |
| Как данные идут через систему | [DATA_FLOW.md](docs/DATA_FLOW.md) |
| **Перед написанием модуля** — образцы кода | [PATTERNS.md](docs/PATTERNS.md) |
| Запуск, тесты, env, CLI, **все ловушки окружения** | [DEV_GUIDE.md](docs/DEV_GUIDE.md) |
| Плата: стенд, выпуск, изделия (`bun run board`, `release`, `board:factory`) | [BOARDS.md](docs/BOARDS.md) |
| Почему решено так | [ADR — оглавление, колонка «когда читать»](docs/adr/README.md), [план и решения этапов](docs/plan/README.md) |
| Незакрытое (`T…`), отложенное (`D…`) | [BACKLOG.md](docs/plan/BACKLOG.md) — искать по номеру, целиком не читать |

**Беречь контекст.** Не читать целиком: `docs/plan/archive/*`, `BACKLOG.md` (хук откажет) — только поиском. Словарь
`shared/src/messages/ui/` — файл своего экрана. Документ модуля — нужный раздел. **Файл длиннее 300 строк — найти
символ поиском и читать его окрестность**, а не весь файл.

**Куда писать.** Как устроено сейчас — `docs/modules/` (без истории шагов). Почему так — ADR. Что сделано в шаге —
заметка ≤ 15 строк в конец [progress-log.md](docs/plan/progress-log.md). Что не доделано — строка в BACKLOG.

## Работа по шагам

Порядок — [docs/plan/AGENTS.md](docs/plan/AGENTS.md), обязателен. **Ровно один шаг** за раз и ровно то, что в нём
написано: не забегать вперёд, не расширять объём (заметил проблему вне шага — строка в BACKLOG, не чинить молча).
`[x]` в PROGRESS — только после зелёной `bun run step:check`. Шаг изменил API, таблицы, поток данных или правило —
документ в `docs/` обновляется в том же коммите. Правка схемы БД — по скиллу `db-migration`, разведка на
терминале — по скиллу `recon`.

## Запреты

Нарушение любого — повод переделать работу.

1. **Никаких JSON/JSONB-полей в БД.** Ни `Json`, ни `Json?`, ни массивов скаляров. Всё реляционно, отдельными
   таблицами и колонками. Структуру JSON невозможно безопасно мигрировать.
2. **Никаких новых зависимостей без спроса.** Сначала ищи решение во встроенном в Bun.
3. **`Bun.password`, а не bcrypt/argon2.** Пин-коды сотрудников **не хэшируются, а шифруются** встроенным
   `node:crypto`: терминалам нужен пин в открытом виде (ADR-0009).
4. **События неизменяемы.** Никаких `UPDATE`/`DELETE` по `events` из кода приложения (то же для `events_archive`,
   `persona_changes`, `passage_outcomes`, `report_documents`, `intercom_missed_calls` и
   `intercom_missed_call_recipients`).
5. **Никаких секретов в репозитории.** Приватный ключ лицензий, пароли БД, ключ пин-кодов — только в env и `.gitignore`.
6. **Пин-код нигде не логируется и не отдаётся** — ни в логах, ни в событиях, ни в истории изменений, ни в ответах
   API. Ни в открытом, ни в зашифрованном виде.

## Версии

Фиксированные, **без** `^` и `~`:

```
bun 1.4.2 · @nestjs/core 12.0.3 · prisma / @prisma/client 7.10.0 (НЕ 8.x — ADR-0001, stage7) ·
typescript 5.9.3 (НЕ 7 — ADR-0003) · react 19.3.0 · @mantine/core 9.6.1 · vite 8.3.0 · zod 4.6.5
```

## Язык

- **Имена** (переменные, типы, файлы) — английский. **Комментарии в коде** — русский; английские комментарии в
  существующих файлах не переводить.
- **Тексты для пользователя** — русский, только в словарях `shared/src/messages/` (интерфейс — `ui/<экран>.ts`; правила —
  [packages/client/AGENTS.md](packages/client/AGENTS.md#тексты)). Никаких русских строк в компонентах и сервисах —
  это проверяет `bun run step:check`.
- **Сообщения для разработчика** (`throw new Error('Root element #root not found')`) — английские, не в словарь.
- **Общение с пользователем и коммиты** — русский.

## Ошибки

Единый формат для UI и внешнего API. Никогда не бросай голый `throw new Error('текст')` из бизнес-логики.

```ts
// код — только в shared/src/errors/codes.ts (статус + шаблон)
throw new AppException('persona.cardTaken', { cardNo, fio, personaId });
```

- В `params` всегда клади **идентификаторы** (`personaId`), а не только текст: по ним клиент строит ссылку.
- **ФИО не склоняется**: `{fio}` только в именительном падеже — `… — владелец: {fio}`, не «Сотруднику {fio} …».

## Сервер, база данных, тесты

Правила — в [packages/server/AGENTS.md](packages/server/AGENTS.md): **прочитать перед любой правкой в
`packages/server/`**. Самое частое, что там нарушают: доступ закрыт по умолчанию (`AccessGuard`, маршрут объявляет
`@RequirePermissions` / `@SessionOnly` / `@Public`); транзакция с аудитом — только `withDomainEvents`; к терминалу —
только через драйвер и вне транзакции; Prisma в тестах не мокать; ожидаемая ошибка — `expectRejects`; правка
схемы — по скиллу `db-migration`.

## Команды

```bash
bun run dev                              # сервер :3000 + клиент :5173 (первый раз: docker compose up -d && bun run dev:setup)
bun run step:check [-- <пути> | --quick] # проверка шага одной командой: типы, русские строки, ссылки, тесты
bun run test [-- <пути>]                 # только тесты; test:load — замеры
cd packages/server && bunx --bun prisma migrate dev --name <имя>   # Prisma — ВСЕГДА --bun и из packages/server
```

Странная ошибка окружения (Prisma под Node, `localhost`, пути Windows, Playwright) — сначала таблица
[«Известные ловушки»](docs/DEV_GUIDE.md#известные-ловушки).

## Целевое железо

Orange/Raspberry Pi, 1–4 ГБ RAM (профиль памяти — [ADR-0039](docs/adr/0039-memory-profile-by-board.md)), SD или eMMC.
Сервер работает **вне Docker** (нужны `/proc` и `/sys` для HWID); в Docker только Postgres. Любое решение проверять
вопросом: что будет при 2 000 сотрудников, 40 терминалах и 1 ГБ памяти.
