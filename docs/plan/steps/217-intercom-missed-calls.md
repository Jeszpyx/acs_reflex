# Шаг 217. [UI] Пропущенные вызовы со снимком звонящего

**Этап:** 6, фаза T · **Зависит от:** [215] · **Тип:** серверный + UI

## Цель

Никто не ответил (или никого не было в сети, или все отклонили) — у адресатов номера на главной: «Пропущенный вызов:
«Вход в цех» → 5 «Начальник производства», 14:32, звонил 58 с» и **фото звонящего**. Админ видит все пропущенные.
Решение заказчика 2026-10-29: переадресации нет, только событие (ADR-0042, п. 6).

Прочитай: [ADR-0042](../../adr/0042-intercom-numbers-sip-station.md), п. 6; [ADR-0017](../../adr/0017-passage-photos.md)
и `devices/events/passage-photo-storage.ts` (хранение кадров), шаги 208–209 (`report-originals`: папки по дням,
уборка, «< 1 ГБ свободно — не писать»); разведка Д13: снимок `GET /ISAPI/Streaming/channels/101/picture` (≈34 КБ,
≈0,2 с; `channels/1/picture` — 404).

## 1. Снимок

- В начале звонка (`ringing`, шаг 215; у «Центра» — 178) — `GET /ISAPI/Streaming/channels/101/picture` через
  `DeviceLane` (приоритет `door`), таймаут 3 с; держать в памяти до итога вызова. Ответили — выбросить, **на диск
  не писать** (ничего не записываем о разговорах, ADR-0033 п. 7).
- Пропущен — файл `data/intercom-snapshots/ГГГГ/ММ/ДД/<id>.jpg` (каталог 700, файл 600), срок
  `INTERCOM_SNAPSHOT_RETENTION_DAYS` (30, `0` — не хранить), уборка папками раз в час (как оригиналы отчётов),
  свободно < 1 ГБ — не писать. Не удалось снять — пропущенный без фото.
- Канал `101` — из возможностей (`device_capabilities`, канал видео терминала), не константой: шаг 175 уже читает
  `Streaming/channels`.

## 2. Таблицы (миграция `intercom_missed_calls`) — только `INSERT`

| Таблица | Колонки |
|---|---|
| `intercom_missed_calls` | `id uuid`, `occurred_at`, `device_id uuid null` (FK `SetNull`), `device_name_snapshot`, `number_id uuid null` (FK `SetNull`), `number_snapshot varchar(4)`, `number_name_snapshot`, `origin` (`sip`/`center`, CHECK), `reason` (`noAnswer`/`unavailable`/`allDeclined`/`cancelled`, CHECK), `ring_seconds smallint`, `has_snapshot bool` |
| `intercom_missed_call_recipients` | `missed_call_id` (FK `Cascade`), `user_id` (FK `Cascade`), PK |

- Код приложения строки **не меняет и не удаляет** (как `events`, AGENTS.md, запрет 4 — добавь таблицы в этот список
  в AGENTS.md). Снимок удаляется по сроку файлом; `has_snapshot` не трогается — API отвечает `404`, если файла нет.
- Запись — в той же транзакции `withDomainEvents`, что и аудит `intercom.callMissed` (шаг 215).

## 3. API

| Метод и путь | Доступ | Ответ |
|---|---|---|
| `GET /intercom/calls/missed?since=&all=` | `@SessionOnly`; `all=1` — только с `intercom.manage` | свои пропущенные (адресат) за ≤ 7 дней: время, терминал, номер, причина, длительность, `hasSnapshot` |
| `GET /intercom/calls/missed/:id/snapshot` | адресат этого пропущенного или `intercom.manage` | `image/jpeg`, `Cache-Control: private, max-age=3600`; чужой — `404` |

## 4. UI

- Главная: `components/home/MissedCallsCard.tsx` — пропущенные текущего пользователя за сутки; пусто — блок не
  показывается. Строка: миниатюра снимка (клик — крупно в `Modal`), «14:32 · «Вход в цех» → 5 Начальник
  производства», причина словами («никто не ответил», «вы были не в сети», «все отклонили», «посетитель положил
  трубку»), «звонил 58 с», кнопка «Видео» (открыть окно терминала шага 177 — только с `intercom.use`).
- SSE: новый пропущенный — адресатам адресно (`intercom.callForMe` шага 215 или отдельный `intercom.missedForMe`) →
  `invalidateQueries`.
- Журнал: запись `intercom.callMissed` со ссылкой на снимок (для `intercom.manage`).

## Тексты

`UI_MESSAGES.intercom.missed` — заголовок, причины, `ringSeconds(n)`.

## Тесты

- `intercom-missed-calls.e2e.spec.ts`: «нет ответа → строка, адресаты, файл снимка»; «ответили — файла нет»;
  «снимок не снялся за 3 с — без фото»; «чужой пропущенный и чужой снимок — 404»; «`all=1` без `intercom.manage` —
  403»; «уборка по сроку удаляет файл, API — 404»; «< 1 ГБ — не пишет».
- `intercom-missed-calls.integration.spec.ts`: CHECK причины и источника; удаление учётной записи убирает её из
  адресатов; удаление номера оставляет снимки номера и названия.
- UI: `ui:check` главной с пропущенным (фейковый терминал) — светлая, тёмная, 390 px.

## После

- `docs/modules/intercom.md`, `DATA_MODEL.md`, `production.md` (каталог снимков в бэкапе — **нет**: снимки
  временные; записать почему), AGENTS.md — таблицы в запрете 4.
- `[x]` в PROGRESS, заметка, коммит.
