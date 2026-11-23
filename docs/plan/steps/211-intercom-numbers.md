# Шаг 211. Справочник номеров домофона (сервер)

**Этап:** 6, фаза T · **Зависит от:** [173] (может идти параллельно с 174–177 и 210) · **Тип:** серверный

## Цель

В системе есть справочник: «5 — Начальник производства → учётные записи Петров П. П.; можно открыть дверь; набирается
только с терминалов зоны «Цех»». Плюс настройка «Кнопка «Центр» звонит на номер N» — общая и у отдельного терминала.
Заливка на терминалы — шаг 214, звонки — 215 и 178.

Прочитай: [ADR-0042](../../adr/0042-intercom-numbers-sip-station.md), п. 2–5; [PATTERNS](../../PATTERNS.md);
`modules/access-groups/` (образец «справочник + связи + аудит + сверка через `audit.committed`»).

## 1. Таблицы (миграция `intercom_numbers`)

| Таблица | Колонки | Ограничения |
|---|---|---|
| `intercom_numbers` | `id uuid`, `number varchar(4)`, `name varchar(64)`, `can_open_door bool default false`, `all_terminals bool default true`, `created_at`, `updated_at` | `number` unique; CHECK `number ~ '^[0-9]{1,4}$'`; CHECK `length(trim(name)) between 1 and 64` |
| `intercom_number_recipients` | `number_id`, `slot smallint`, `user_id` | PK (`number_id`, `slot`); unique (`number_id`, `user_id`); CHECK `slot between 1 and 16`; FK — `Cascade` с обеих сторон |
| `intercom_number_devices` | `number_id`, `device_id` | PK; FK `Cascade`; «можно набрать с» этого терминала (при `all_terminals = false`) |
| `intercom_number_territories` | `number_id`, `territory_id` | PK; FK `Cascade` у номера, `Restrict` у зоны; «с терминалов этой зоны» (терминал в зоне — по размещению двери, `devices.territory_id`) |
| `intercom_settings` | `id smallint` (CHECK `= 1`), `center_number_id uuid null` | FK `SetNull` |
| `intercom_device_settings` | `device_id` PK, `center_number_id uuid null` | FK устройства `Cascade`, номера `SetNull`; строки нет — общая настройка |

- Лимит адресатов — колонка `slot` + CHECK + unique (AGENTS.md: не `COUNT` в коде). 16 — с запасом: звонок у 16
  браузеров ещё дёшев.
- `number` — строка, не число: `05` и `5` — разные номера терминала (уточнит разведка 210, С9; если терминал их не
  различает — CHECK `number !~ '^0[0-9]'` и тест).
- «Можно набрать с» терминала = `all_terminals` ИЛИ терминал в `intercom_number_devices` ИЛИ его зона в
  `intercom_number_territories`. Функция `numbersAllowedOn(deviceId)` — **одна**, SQL-фрагмент
  `intercom/number-scope.sql.ts` (как `effectiveGrantsSql`): ей пользуются заливка (214), вызов (215) и экран.

## 2. Права

- `intercom.manage` «Справочник номеров домофона» (`group: 'intercom'`, `implies: ['users.view', 'devices.view']` —
  чтобы выбрать адресатов и терминалы). Группу `intercom` «Домофония» добавляет шаг 175 (`intercom.use`); если 211
  идёт раньше — добавь группу здесь.
- Быть адресатом номера права не требует (ADR-0042, п. 4).

## 3. API — `modules/intercom/numbers/`

| Метод и путь | Право | Вход → ответ |
|---|---|---|
| `GET /intercom/numbers` | `intercom.manage` | `IntercomNumberView[]`: номер, название, адресаты (`{ userId, displayName, isActive }`), флаг двери, «откуда» (`allTerminals`, устройства, зоны), сколько терминалов его получат |
| `POST /intercom/numbers` | `intercom.manage` | `intercomNumberInputSchema` → view |
| `PUT /intercom/numbers/:id` | `intercom.manage` | то же |
| `DELETE /intercom/numbers/:id` | `intercom.manage` | 204; номер «Центра» — в общей настройке и у терминалов обнуляется (`SetNull`), в ответе и аудите — сколько |
| `GET /intercom/settings` | `intercom.manage` | `{ centerNumberId, deviceOverrides: [{ deviceId, centerNumberId }] }` |
| `PUT /intercom/settings` | `intercom.manage` | `{ centerNumberId: string \| null }` |
| `PUT /intercom/devices/:deviceId/center` | `intercom.manage` | `{ centerNumberId: string \| null; inherit: boolean }` — `inherit` удаляет строку |
| `GET /users/:id/intercom-numbers` | `users.view` | номера, где учётная запись — адресат (карточка учётной записи) |

- Схемы — `shared/src/intercom/numbers.ts` (Zod): номер `^[1-9][0-9]{0,3}$` (без ведущего нуля и не `0` — терминал хранит `05` как `5`, `0` не принимает; шаг 210), название 1–64 после `trim`, адресаты 1–16 без
  повторов (пустой список — ошибка: номер без адресатов всегда «нет ответа», такой номер не нужен), «откуда» —
  `allTerminals: true` или хотя бы одно устройство/зона.
- Ошибки (`shared/src/errors/codes.ts`): `intercom.numberTaken` (`{ number, name, numberId }` — «Номер 5 уже занят:
  «Начальник производства»»), `intercom.numberNotFound`, `intercom.recipientNotFound` (`{ userId }`),
  `intercom.deviceNotTerminal` (`{ deviceId }`). `P2002` по `number` — ловить вокруг `withDomainEvents` → `numberTaken`.
- Деактивированная учётная запись остаётся в номере (вернут — снова звонит), в view — `isActive: false`; удалённая —
  уходит каскадом; номер без адресатов после этого — в view `recipients: []` и предупреждение на экране (212).

## 4. Аудит и сигнал сверки

- `intercom.numberCreated`, `intercom.numberUpdated` (что изменилось: адресаты, флаг, «откуда»), `intercom.numberDeleted`,
  `intercom.centerChanged` (общая или у терминала) — `withDomainEvents`, группа аудита «Домофония»,
  `requiredPermission: 'intercom.manage'`.
- `SYNC_RULES` (как у групп доступа): `intercom.number*` → затронутые терминалы (старое «откуда» ∪ новое);
  `intercom.centerChanged` → без заливки (номер «Центра» на терминал не пишется — это маршрут на сервере).
  Смена размещения двери (`device.placement*`) уже будит сверку устройства — заливка 214 пересчитает номера по зоне.

## Тесты

- `intercom-numbers.integration.spec.ts` (реальная БД): «номер уникален»; «CHECK формата номера»; «17-й адресат —
  отказ БД»; «удаление учётной записи убирает её из адресатов»; «удаление номера обнуляет «Центр» у терминала и
  общий»; «зона с номером не удаляется (`Restrict`)».
- `number-scope.integration.spec.ts`: «все терминалы»; «только выбранный терминал»; «терминал зоны»; «терминал без
  размещения — только при `all_terminals` или явном выборе».
- `intercom-numbers.e2e.spec.ts`: CRUD; «без `intercom.manage` — 403»; «занятый номер — 409 `numberTaken` с id»;
  «аудит в той же транзакции»; `GET /users/:id/intercom-numbers`.
- Матрица доступа — новые маршруты под `@RequirePermissions`.

## После

- `docs/modules/intercom.md` (создай, если шаг 174 ещё не создал) — справочник, таблицы, API; `DATA_MODEL.md` —
  таблицы; `docs/modules/auth-permissions.md` — право.
- `[x]` в PROGRESS, заметка, коммит.
