# Шаг 74. Лента истории изменений

**Фаза:** H · **Зависит от:** [73] · **Тип:** UI

## Цель

В карточке сотрудника появляется лента «История изменений»: кто, когда и что сделал с этим человеком. Лента обновляется сама, когда другой оператор что-то меняет.

## Контекст

API — шаг 71:

- `GET /personas/:id/history?cursor=` под правом `personas.history`;
- ответ — `PersonaHistoryPage { items: PersonaHistoryEntry[]; nextCursor: string | null }`, страница по `PERSONA_HISTORY_PAGE_SIZE = 20`, новые сверху;
- `PersonaHistoryEntry`: `occurredAt`, `title` (готовый заголовок из каталога событий), снимки актора, `identifierValue` (номер карты или автономер) и `changes: Array<{ field, before, after }>`.

Что лежит в `changes` (шаги 72–73):

- значения — строки-снимки. Подразделение — путь «Завод / Цех 1 / Склад», должность и группа — имена, даты — `'ГГГГ-ММ-ДД'`, `null` — пусто;
- у `persona.created` все `before` равны `null`: это начальные значения;
- у идентификаторов `changes` пуст, а номер лежит в `identifierValue`. У пин-кода и фото номера нет.

На клиенте уже есть:

- карточка [`routes/persona.tsx`](../../../packages/client/src/routes/persona.tsx) — шапка, сведения, идентификаторы;
- бесконечная лента по курсору — образец в [`routes/journal.tsx`](../../../packages/client/src/routes/journal.tsx) (`useInfiniteQuery`);
- `formatDateTime`, `formatDateOnly` — в [`lib/format.ts`](../../../packages/client/src/lib/format.ts);
- SSE: любое событие `persona.*` инвалидирует `queryKeys.personas.all` ([`invalidation-map.ts`](../../../packages/client/src/lib/sse/invalidation-map.ts)).

## Что сделать

### 1. API и ключ запроса

- `personasApi.history(id, cursor?)` → `GET /personas/:id/history`, `cursor` — в `query`.
- `queryKeys.personas.history(id)` → `['personas', 'history', id]`. Ключ обязан начинаться с `'personas'`: тогда SSE-инвалидация `personas.all` обновит ленту без новых строк в карте инвалидации.

### 2. Компонент ленты

`components/personas/history/PersonaHistoryFeed.tsx`, проп — `personaId`. Компонент не знает, где он стоит: шаг 78 откроет его в `Drawer` для удалённого сотрудника.

- `useInfiniteQuery`: `initialPageParam: undefined`, `getNextPageParam: (last) => last.nextCursor ?? undefined`.
- Четыре состояния: загрузка (`Loader`), ошибка (`Alert` + «Повторить»), пусто, данные. Пусто — «Изменений пока нет». У сотрудников, заведённых до шага 71, так и будет, это нормально.
- Кнопка «Показать ещё», пока есть следующая страница (`hasNextPage`), с `loading` на время подгрузки.
- Разметка — Mantine `Timeline`, один `Timeline.Item` на запись:
  - заголовок — `entry.title`;
  - строка мелким серым: `formatDateTime(occurredAt)` · кто. Кто — `actorNameSnapshot ?? actorLoginSnapshot`, а если оба пусты — «Система» (`UI_MESSAGES.journal.systemActor`, не дублируй строку);
  - `identifierValue`, если есть, — моноширинным шрифтом, как номера в блоке идентификаторов;
  - изменения — по строке на поле: подпись поля и значения.

Как показывать значение:

| Случай | Вид |
|---|---|
| поле-дата (`PERSONA_HISTORY_DATE_FIELDS`) | `formatDateOnly(value)` — **не** `new Date(value)`, иначе дата сдвинется на сутки (_PATTERNS.md, «Даты без времени») |
| `null` | `UI_MESSAGES.common.emptyValue` («—») |
| запись `persona.created` | только «стало»: «Группа доступа: Общая» |
| остальные записи | «было → стало»: «Группа доступа: Общая → Ночная смена» |
| примечание | Mantine `Spoiler` высотой в 3 строки, `whiteSpace: 'pre-wrap'`: примечание бывает до 1000 символов и не должно раздувать ленту |

Подписи полей — словарём `UI_MESSAGES.personaHistory.fields` с `satisfies Record<PersonaHistoryField, string>`: новое поле истории без подписи не скомпилируется.

### 3. Место в карточке

В `routes/persona.tsx` под `IdentifiersSection`:

```tsx
<PermissionGate permission="personas.history">
  <Paper withBorder p="md">
    <Stack gap="sm">
      <Title order={3}>{UI_MESSAGES.personaHistory.title}</Title>
      <PersonaHistoryFeed personaId={persona.data.id} />
    </Stack>
  </Paper>
</PermissionGate>
```

**Без `fallback`**: у оператора без права блока просто нет. Запрос истории в этом случае не уходит — `PermissionGate` не монтирует компонент. Это отличие от кнопок: кнопка без права остаётся на месте неактивной (`GatedButton`), а раздел, который нельзя смотреть, скрыт (сценарий приёмки №4).

### 4. Тексты

`UI_MESSAGES.personaHistory`: `title`, `empty`, `loadMore`, `fields`, функция `change(before, after)` → `` `${before} → ${after}` ``, подписи `Spoiler` («Показать полностью» / «Свернуть»).

## Ограничения

- Серверных изменений нет.
- Никакого `setQueryData`: только инвалидация (AGENTS.md).
- Ленту не фильтровать и не группировать на клиенте: порядок и состав отдаёт сервер.
- Не переводить `type` в текст на клиенте: `title` уже пришёл с сервера.
- Никаких библиотек для ленты и дат.

## Паттерны

- Четыре состояния экрана — чек-лист шага 45.
- Лента по курсору — как журнал (шаг 43).
- Тексты — только `UI_MESSAGES`; проверка кириллицы в клиенте — пусто.

## После

- `bun run test`, `bun run typecheck` (зелёные)
- Проверка кириллицы в клиенте — пусто
- Визуально (`bun run ui:check -- --route /personas/<id> --headed` и руками):
  - создать сотрудника, сменить ему группу и срок доступа, выдать карту, установить пин, загрузить фото. В ленте пять записей в обратном порядке, у изменения группы — «Общая → Ночная смена», даты срока — в виде `ДД.ММ.ГГГГ` без сдвига;
  - у записи о пин-коде нет никакого значения. Во вкладке Network ответ истории не содержит пина;
  - записей больше 20 — «Показать ещё» подгружает следующие, без повторов;
  - оператор с одним `personas.view` видит карточку без блока истории, и запроса `/history` в Network нет;
  - два окна: карта, выданная в одном, появляется в ленте открытой карточки в другом без перезагрузки;
  - длинное примечание в ленте свёрнуто и разворачивается.
- Отметить `[x]` на шаге 74 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Лента — главный ответ на вопрос охраны «почему у него перестала открываться дверь». Поэтому запись должна читаться без расшифровки: что было, что стало, кто и когда. Если строку приходится объяснять словами, её вид надо поправить.
