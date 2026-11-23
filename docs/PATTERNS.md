# Паттерны проекта

Устоявшиеся образцы. Новый код пишется по ним, а не изобретается заново.
Файлы, на которые ссылается этот документ, — рабочие: их можно открыть и скопировать структуру.

## Модуль сервера

Эталон: [`modules/health/`](../packages/server/src/modules/health/)

```
modules/<имя>/
  <имя>.controller.ts    HTTP-слой: маршруты, права, валидация
  <имя>.service.ts       бизнес-логика
  <имя>.repository.ts    работа с Prisma (при soft-delete — обязателен)
  <имя>.module.ts        сборка модуля
  <имя>.spec.ts          тесты
```

Модуль подключается в [`app.module.ts`](../packages/server/src/app.module.ts).

## Ошибки

**Никогда** не бросать `throw new Error('текст')` из бизнес-логики.

1. Добавить код в [`shared/src/errors/codes.ts`](../packages/shared/src/errors/codes.ts):

```ts
'persona.cardTaken': {
  status: ErrorStatus.conflict,
  // ФИО — только в именительном падеже: склонения в проекте нет,
  // и «присвоена сотруднику {fio}» дало бы «сотруднику Иванов Иван».
  template: 'Карта {cardNo} уже выдана — владелец: {fio}',
},
```

2. Бросить с параметрами:

```ts
throw new AppException('persona.cardTaken', {
  cardNo: card.number,
  fio: owner.shortName,
  personaId: owner.id,   // ← идентификатор обязателен: по нему UI строит ссылку
});
```

Клиент получит готовый `message` для нотификации и `params` для перехода к конфликтующей записи. Преобразованием в HTTP-ответ занимается [`AllExceptionsFilter`](../packages/server/src/common/filters/all-exceptions.filter.ts) — руками ответ не собирать.

## Валидация

Схема Zod живёт в `shared` и используется обеими сторонами:

```ts
// shared/src/schemas/position.ts
export const createPositionSchema = z.object({
  name: z.string().trim().min(1, 'Укажите название').max(100),
});
export type CreatePositionDto = z.infer<typeof createPositionSchema>;

// server: контроллер
@Post()
create(@Body(new ZodValidationPipe(createPositionSchema)) dto: CreatePositionDto) {}
```

Ошибки автоматически попадают в `fieldErrors` с точечными путями (`cards.1.number`), клиент подсвечивает конкретные поля.

**Форма на клиенте — всегда `form.onSubmit(handleSubmit, revealFormErrors)`** (`client/src/lib/forms.ts`). Без второго
аргумента длинная форма (шторка, карточка) на «Сохранить» молча подсвечивает поле за краем экрана — кнопка выглядит
заглушкой. `revealFormErrors` прокручивает к первому полю с `aria-invalid` и ставит в него курсор, а если поля на
экране нет — показывает текст ошибки уведомлением. Ошибки сервера (`applyServerFieldErrors`) раскрываются так же.
Своё поле не на `Input` Mantine (группа карточек) при ошибке ставит `aria-invalid` само — образец `OptionCheckCards`.

## Запросы с клиента

Только через TanStack Query, никаких `useEffect` + `fetch`:

```ts
const positions = useQuery({
  queryKey: ['positions'],
  queryFn: () => api.get<Position[]>('/positions'),
});

const create = useMutation({
  mutationFn: (dto: CreatePositionDto) => api.post<Position>('/positions', dto),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['positions'] });
    notify.success(UI_MESSAGES.positions.created);
  },
});
```

Ошибки мутаций показываются автоматически через `mutationCache` в [`query-client.ts`](../packages/client/src/lib/query-client.ts). Свой `onError` нужен только при особой обработке — например, для диалога подтверждения.

## Транзакции и аудит

Аудит пишется `AuditWriter` внутри той же транзакции, что и бизнес-операция
(шаг 35). Отсюда следует правило о том, кто транзакцию открывает.

**Транзакцию открывает сервис, а не репозиторий.** Границу транзакции задаёт
бизнес-операция («создать оператора с правами и записать событие»), а её знает
только сервис. Репозиторий, открывающий `$transaction` внутри себя, делает свою
транзакцию недоступной снаружи: `AuditWriter` получить тот же `tx` уже не может,
и событие уезжает в отдельную транзакцию — то самое состояние «операция прошла,
события нет», ради исключения которого шаг 35 и сделан.

Методы репозитория принимают `PrismaLike` первым параметром и никогда не берут
клиент из `this.prisma`:

```ts
// repository — без $transaction внутри
async createWithPermissions(
  db: PrismaLike,
  data: { login: string; passwordHash: string; displayName: string; isActive: boolean },
  permissions: readonly Permission[],
  createdById: string | null,
): Promise<User> {
  const user = await db.user.create({ data: { ...data, createdById } });
  if (permissions.length > 0) {
    await db.userPermission.createMany({
      data: permissions.map((permission) => ({ userId: user.id, permission })),
    });
  }
  return user;
}

// service — владеет транзакцией и границей аудита
const user = await withDomainEvents(this.prisma, this.domainEvents, this.outbox, async (tx) => {
  const created = await this.repository.createWithPermissions(tx, data, dto.permissions, actor.id);
  await this.audit.write(tx, {
    type: 'user.created',
    actor: toAuditActor(actor),
    target: { user: { id: created.id, login: created.login } },
    params: { login: created.login },
  });
  return { result: created };
});
```

**Транзакция с `audit.write` внутри открывается через `withDomainEvents`,
а не через `prisma.$transaction` напрямую** — даже когда доменных событий нет
(как в примере выше: возвращается только `result`). `withDomainEvents` — это
единственная в проекте точка «после коммита»: там эмитятся доменные события
и будится диспетчер SSE (`poke()`, шаг 39). Прямой `$transaction` с
`audit.write` внутри событие запишет, но клиенты узнают о нём только со
следующим тиком polling'а — до полусекунды спустя. См. [ADR-0006](adr/0006-poke-in-with-domain-events.md).

`PrismaLike` (`PrismaService | TransactionClient`) — из
[`database/transaction.types.ts`](../packages/server/src/database/transaction.types.ts).
Параметр обязателен и для однозапросных методов (`findById`, `deleteById`): звать
их и внутри транзакции, и снаружи приходится одинаково часто, а необязательный
`db?` даёт молчаливый промах — забыли передать `tx`, чтение ушло мимо
транзакции и не увидело её изменений. Чтение вне транзакции вызывается явно:
`this.repository.findById(this.prisma, id)`.

Так уже устроен [`LicenseService.activate(key, tx)`](../packages/server/src/modules/license/license.service.ts),
вызываемый из транзакции [`ActivationService`](../packages/server/src/modules/license/activation.service.ts).

Три следствия, о которые легко споткнуться:

1. **Внутри транзакции — только БД.** Хэширование пароля (`Bun.password` — сотни
   миллисекунд), вычисление HWID, HTTP-вызовы считаются до `$transaction`:
   соединений в пуле немного, а на Pi они дороги.
2. **Инвалидация кэшей и доменные события — после коммита**, за пределами
   колбэка `$transaction`. Сброшенный кэш при откате транзакции — рассинхрон;
   доменное событие при откате — сообщение о том, чего не случилось.
3. **Перехват `P2002` — вокруг всей транзакции**, а не вокруг вызова
   репозитория: нарушение уникального индекса может всплыть на коммите.

## e2e-тест модуля

`createTestAppConfig` — единственная подделка `AppConfigService` для всех
e2e: тип выведен из класса, поэтому новый геттер без значения в подделке
даёт ошибку компиляции, а не `undefined` в рантайме (шаг 44). `createE2eApp`
поднимает приложение поверх неё одной строкой: своя база Postgres,
активация лицензии, суперадмин, готовые клиенты.

```ts
import { createE2eApp, type E2eApp } from '../../testing/e2e-app';

describe('DevicesController (e2e)', () => {
  let e2e: E2eApp;

  beforeAll(async () => { e2e = await createE2eApp('devices'); });
  afterAll(async () => { await e2e.close(); });

  it('без права — 403', async () => {
    const viewer = await e2e.operator(['devices.view']);
    const res = await viewer.post('/devices', { name: 'Проходная 1' });
    expect(res.status).toBe(403);
  });

  it('POST -> PUT -> DELETE с devices.manage', async () => {
    const manager = await e2e.operator(['devices.manage']);
    const created = await manager.post('/devices', { name: 'Проходная 1' });
    // ...
  });
});
```

`e2e.superadmin()` — клиент от имени суперадмина, созданного при
активации; `e2e.anonymous()` — без сессии; `e2e.prisma` — `PrismaService`
приложения для подготовки данных. `createE2eApp(label, { override })`
принимает колбэк над `TestingModuleBuilder`, когда нужно подменить что-то
ещё (интервал SSE-heartbeat, генератор превью) — образец в
`sse.controller.e2e.spec.ts`.

## Даты без времени

Дата срока доступа (`Persona.validFrom`/`validUntil`, шаг 58) — строка
`'ГГГГ-ММ-ДД'` на всём пути от формы до репозитория: в схеме Zod, в DTO,
в сервисе, в ответе API. `Date` для неё существует ровно в двух функциях
на границе с Prisma — [`toDbDate`/`fromDbDate`](../packages/server/src/common/time/date-only.ts).
За пределами этих двух функций `Date` для даты срока не встречается.

«Сегодня» для сравнения со сроком — `localDateString(new Date())` из
`shared/src/personas/validity.ts`, никогда не `CURRENT_DATE` (часовой пояс
Postgres может не совпадать с локальным) и не `toISOString()` (даёт дату
по UTC, а не по местному времени).

## Нарушение ограничений БД

`common/database/prisma-errors.ts` — `isUniqueViolation`,
`isForeignKeyViolation`, `violatedConstraint`. Форма `error.meta` у
Prisma 7 с адаптером `PrismaPg` не задокументирована и отличается от
классического клиента — установлена экспериментально
(`prisma-errors.spec.ts`, шаг 44), там же зафиксирована JSDoc-ом.

Два способа обработки, оба нужны одновременно:

- **предварительная проверка** (например, `findAccessGroupsUsing` перед
  удалением устройства) — даёт понятную ошибку с полным списком
  конфликтующих записей;
- **перехват вокруг `withDomainEvents`** (`P2002`/`P2003`) — защищает от
  гонки: конфликт мог возникнуть между проверкой и коммитом транзакции.
  Перехватывать нужно вокруг всей транзакции, а не внутри колбэка:
  нарушение может всплыть на коммите, а после ошибки внутри транзакции
  Postgres не выполнит в ней ни одного следующего запроса. Если перехвачен
  `P2003` там, где ожидалась предварительная проверка (устройство добавили
  в группу между проверкой и удалением), — данные для сообщения
  (`{accessGroups}`) нужно перечитать заново: то, что было в переменных
  до отката транзакции, устарело.

## Экран справочника

Эталон: [`pages/positions.tsx`](../packages/client/src/pages/positions.tsx) (маршрут — `routes/positions.tsx`, ленивый) +
[`components/positions/PositionForm.tsx`](../packages/client/src/components/positions/PositionForm.tsx)
(шаг 46, копия экрана устройств шага 45). Экран устройств эталоном больше не
служит: с этапа 2 на нём подключение, проверка связи и живой статус (шаги 92, 96).
Подразделения, расписания и группы доступа копируют
эту структуру без новых решений — общие куски (`PageHeader`, `NoAccess`,
`GatedButton`, `ConfirmModal`, `zodFormValidator`, `applyServerFieldErrors`,
`formatDateTime`) уже вынесены в `components/common/` и `lib/`, писать их
заново не нужно.

Чек-лист нового экрана справочника:

- гейт страницы: вся страница внутри `<PermissionGate permission="..." fallback={<NoAccess />}>`;
- `PageHeader` с заголовком и кнопкой добавления;
- четыре состояния: загрузка (`Loader`), ошибка (`Alert` + кнопка «Повторить»), пусто, данные;
- действия строки — `GatedButton`, а не `PermissionGate`: кнопка остаётся на месте, дизейблится и показывает тултип (сквозной сценарий приёмки №4), в отличие от `users.tsx` (шаг 32), который кнопки прячет;
- форма в `Modal`, одна на создание и изменение, `zodFormValidator` + `applyServerFieldErrors`;
- удаление — `ConfirmModal`;
- ключ в `queryKeys`;
- строки в `SSE_INVALIDATION_MAP` (`<entity>.created/updated/deleted` → ключ справочника) и в `NAV_SECTIONS` (`components/layout/nav-items.ts`) — это единственный список пунктов меню;
- тексты — в `UI_MESSAGES.<экран>`, повторяющееся — в `UI_MESSAGES.common`.

## Тексты интерфейса

Русских строк в компонентах быть не должно — все в [`shared/src/messages/ui.ts`](../packages/shared/src/messages/ui.ts), секцией на экран:

```ts
// shared/src/messages/ui.ts
export const UI_MESSAGES = {
  positions: {
    title: 'Должности',
    created: 'Должность создана',
  },
} as const;
```

```tsx
// в компоненте — только ссылка
<Title order={2}>{UI_MESSAGES.positions.title}</Title>
```

| Случай | Куда |
|---|---|
| Подпись, заголовок, кнопка, нотификация | `UI_MESSAGES.<экран>.<ключ>` |
| Текст с подстановкой | функция в `ui.ts` (`welcomeMessage(name)`), не шаблон в JSX |
| Склонение числительных | туда же (`pluralizeDays`) — это часть текста |
| ФИО в шаблоне ошибки или события | только именительный падеж: `{fio}: выдана карта`, `владелец: {fio}` — ФИО не склоняется |
| Текст ошибки | нигде: приходит с сервера в `message`. Фолбэк — `formatErrorMessage(code)` |
| Сообщение для разработчика | английское, прямо в коде |

## Тесты

Файл `*.spec.ts` рядом с проверяемым кодом.

**Unit** — чистая логика без БД: нормализация номеров, проверка подмножества прав, пересечение интервалов.

**Integration** — инварианты БД на реальной базе. Prisma не мокать: проверяются как раз ограничения СУБД.

```ts
// .rejects не принимает PrismaPromise, а expect(async () => …).toThrow()
// роняет Bun 1.4.2 — только expectRejects (см. «Известные ловушки» в AGENTS.md)
await expectRejects(() => prisma.position.create({ data: { name: duplicate } }));
```

**e2e** — контракт через HTTP, образец: [`all-exceptions.filter.spec.ts`](../packages/server/src/common/filters/all-exceptions.filter.spec.ts).

Каждое правило целостности из плана — отдельный именованный тест.

### Тест с базой — своя база, а не общая

`bun run test` запускает файлы в несколько потоков. Файл, который чистит за собой
(`user.deleteMany()` в `afterEach`) в общей базе, снёс бы данные соседнего —
а лицензия (`license.id = 1`) и суперадмин в проекте вообще существуют
в единственном экземпляре и делиться не могут.

Поэтому каждый файл с БД берёт себе отдельную базу — копию шаблона с миграциями
([`testing/e2e-database.ts`](../packages/server/src/testing/e2e-database.ts), ADR-0037).
Замер скорости (`*.load.spec.ts`) — с `{ durable: true }`: база с записью на диск.
Интеграционный тест, поднимающий `PrismaClient` сам:

```ts
let database: IsolatedPrisma;
let prisma: PrismaClient;

beforeAll(async () => {
  database = await createIsolatedPrisma('users-service');
  prisma = database.prisma;
});

afterAll(async () => {
  await database.close();   // отключает клиент и удаляет базу
});
```

e2e-тест, поднимающий Nest, вместо этого подменяет `databaseUrl`
в `AppConfigService` на `database.databaseUrl` — образец:
[`auth.controller.e2e.spec.ts`](../packages/server/src/modules/auth/auth.controller.e2e.spec.ts).

База живёт ровно один файл, поэтому активация внутри него всегда проходит
с чистого листа: ветвлений «а вдруг лицензию уже занял сосед» быть не должно.

## Что запрещено

| Запрет | Почему |
|---|---|
| Поля `Json` в схеме Prisma | Структуру JSON невозможно безопасно мигрировать |
| `throw new Error('текст')` в бизнес-логике | Нет кода, статуса и текста для пользователя |
| Русские строки в компонентах и сервисах | Тексты живут в `shared/src/messages/ui.ts` — см. «Тексты интерфейса» выше |
| Новые зависимости без согласования | Сначала искать во встроенном в Bun |
| `prisma.persona.findMany` вне репозитория | Обойдёт фильтр мягко удалённых записей |
| `$transaction` внутри метода репозитория | Аудит не сможет попасть в ту же транзакцию — см. «Транзакции и аудит» |
| `prisma.$transaction` с `audit.write` внутри | Мимо `withDomainEvents` — SSE не получит `poke()`, событие доедет на полсекунды позже (ADR-0006) |
| Эндпоинт без объявления доступа (`@RequirePermissions` / `@SessionOnly` / `@Public`) | `AccessGuard` ответит 403 всем, матричный тест (`access.matrix.e2e.spec.ts`) упадёт |
| `@UseGuards` для сессии и прав | Доступ решает только глобальный `AccessGuard`; второй механизм — второе место для ошибки |
| Проверка лимитов через `COUNT` в коде | Гонки; лимит обеспечивается `slot` + CHECK + unique |
| Запись логов в файл | Износ SD-карты; вывод собирает journald |
