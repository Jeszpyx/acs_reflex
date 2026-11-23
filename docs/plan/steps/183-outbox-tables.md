# Шаг 183. Таблицы неотправленного и репозиторий

**Этап:** 5, фаза S · **Зависит от:** [171] · **Тип:** серверный · **Вне плана** — по запросу заказчика 2026-10-17

## Цель

Три таблицы, где будет лежать сообщение рассылки, пока оно не доставлено, и репозиторий к ним. Очередь их ещё
не использует (шаги 184–185) — здесь только хранение и его правила.

Прочитай: [ADR-0035](../../adr/0035-durable-notification-delivery.md), п. 1, 2, 4; `docs/PATTERNS.md`, «Транзакции и
аудит», «Тесты»; ADR-0008 и ADR-0023 — перед `migrate dev`; `delivery/delivery-types.ts` — что такое сообщение очереди.

## Уже сделано (черновик, не закоммичен)

В рабочей копии лежат — **проверь по таблице ниже, не создавай заново**:

- модели `NotificationOutboxMessage`, `NotificationOutboxLine`, `NotificationOutboxDocument` в конце
  `packages/server/prisma/schema.prisma` и поле `outboxMessages` у `NotificationRecipient`;
- миграция `prisma/migrations/20261016221405_notification_outbox/` — **уже применена** к базе разработки
  (`bunx --bun prisma migrate status` — «up to date»). Не удаляй её и не делай `migrate reset`: создай новую миграцию
  с правкой, если что-то не так;
- `src/modules/notifications/delivery/outbox.repository.ts`.

Если черновика нет (`git status` чистый) — сделай всё по описанию ниже.

## 1. Таблицы

| Таблица | Колонки | Ограничения |
|---|---|---|
| `notification_outbox` | `id uuid` PK (задаёт код, не БД), `recipient_id` → `notification_recipients` **Cascade**, `priority`, `icon`, `title`, `at`, `late`, `trigger?`, `source_kind`, `source_id?` (text), `source_label`, `created_at`, `photo_device_id? uuid`, `photo_serial_no? bigint`, `photo_device_time?`, `document_id?` → `notification_outbox_documents` **Restrict** | CHECK `notification_outbox_priority` (`alarm`/`normal`/`bulk`), `notification_outbox_source_kind` (`rule`/`delivery`/`system`/`test`), `notification_outbox_photo_key` (три колонки кадра — все или ни одной); индексы `recipient_id`, `document_id` |
| `notification_outbox_lines` | `outbox_id` → `notification_outbox` **Cascade**, `position smallint`, `text` | PK (`outbox_id`, `position`); CHECK `position >= 0` |
| `notification_outbox_documents` | `id uuid` PK, `name`, `mime`, `bytes bytea`, `verification_number?`, `verification_url?`, `created_at` | CHECK `notification_outbox_documents_verification`: адрес — только при номере |

- Без `Json` и массивов (AGENTS.md, запрет 1) — поэтому строки текста отдельной таблицей.
- `trigger` — без CHECK по каталогу: это копия текста сообщения.
- CHECK — руками в `migration.sql`, как в `20261016162152_mail_recipients`.

## 2. Репозиторий — `delivery/outbox.repository.ts`

Методы принимают `PrismaLike` первым параметром, `$transaction` внутри нет (PATTERNS):

| Метод | Что делает |
|---|---|
| `existingRecipientIds(db, ids)` | `Set` id из списка, которые есть в `notification_recipients` |
| `insertDocuments(db, rows)` | `createMany`; пустой список — без запроса |
| `insertMessages(db, rows)` | `createMany` сообщений, затем `createMany` строк (`position` — индекс строки) |
| `deleteMessages(db, ids, documentIds)` | `deleteMany` сообщений; затем из `documentIds` — только документы без сообщений (`messages: { none: {} }`) |
| `findAll(db)` | все сообщения по (`created_at`, `id`), строки по `position`, документ целиком; `bytes` → `Uint8Array` |

Типы строк — `OutboxMessageRow` (колонки + `lines: readonly string[]`), `OutboxDocumentRow`, `StoredOutboxRow`
(сообщение с `document` вместо `documentId`).

## Тесты

`delivery/outbox.repository.spec.ts`, БД — `createIsolatedPrisma('outbox-repository')`, ошибки — `expectRejects`:

- «priority вне списка — отказ»;
- «source_kind вне списка — отказ»;
- «ключ кадра частично — отказ»;
- «адрес проверки без номера — отказ»;
- «удаление получателя удаляет его сообщения и строки»;
- «документ со ссылкой не удаляется»;
- «insertMessages и findAll — строки по порядку, документ целиком»;
- «deleteMessages удаляет документ без ссылок и оставляет со ссылками»;
- «existingRecipientIds — только существующие».

Получателя для теста создай прямо `prisma.notificationRecipient.create` с полями активного получателя Telegram
(образец — `notification-outbox.spec.ts`, блок «с БД»).

## Подсказки исполнителю

- Prisma — всегда `bunx --bun prisma …` из `packages/server`. После правки схемы — `bunx --bun prisma generate`.
- `migrate dev` предлагает пересоздать `events` или удалить индексы — **остановись** (ADR-0008).
- `Bytes` в Prisma ждёт `Uint8Array<ArrayBuffer>` — приведение типа при записи.
- Ожидаемую ошибку проверять только `expectRejects(() => …)`.

## Готово, когда

- `bun run test`, `bun run typecheck` — зелёные; проверка кириллицы из AGENTS.md — пусто.
- `docs/DATA_MODEL.md` — три таблицы (по образцу соседних строк).
- `[x]` у шага 183 в PROGRESS, заметка в progress-log, коммит «Шаг 183: …».
