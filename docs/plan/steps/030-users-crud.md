# Шаг 30. CRUD пользователей, проверка подмножества прав

**Фаза:** D · **Зависит от:** [29] · **Тип:** серверный

## Цель

Дать администратору заводить операторов и выдавать им права, не позволяя выдать больше, чем есть у себя. Это первый модуль проекта с полноценным CRUD — он станет образцом для справочников фазы F.

## Контекст

Модель [`User`](../../../packages/server/prisma/schema.prisma) уже существует: `login`, `passwordHash`, `displayName`, `isSuperadmin`, `isActive`, `createdById` (`SetNull`), связи `permissions: UserPermission[]` и `sessions: Session[]`. Модель `UserPermission` — составной ключ `(userId, permission)`, `onDelete: Cascade`. Новых полей схема не требует; миграция на этом шаге не нужна.

В [`catalog.ts`](../../../packages/shared/src/permissions/catalog.ts) уже есть `findExcessPermissions(granted, available)` — возвращает список прав, выходящих за пределы имеющихся. Он написан ровно под этот шаг, используй его, а не пиши проверку заново.

Коды ошибок `permission.notSubset` («Нельзя выдать права, которых нет у вас: {permissions}») и `permission.superadminProtected` уже в [`codes.ts`](../../../packages/shared/src/errors/codes.ts).

Хэширование — [`PasswordService`](../../../packages/server/src/modules/auth/password.service.ts) (`Bun.password`). Сброс кэша прав — `PermissionsService.invalidate(userId)`. Образец структуры модуля — `_PATTERNS.md`.

## Что сделать

### 1. Shared: схемы

`shared/src/schemas/user.ts`:

- `createUserSchema`: `login` (переиспользуй `loginSchema` из [`activation.ts`](../../../packages/shared/src/schemas/activation.ts) — не дублируй правила), `password`, `displayName`, `permissions: Permission[]`, `isActive`;
- `updateUserSchema`: всё то же, но без пароля и частично (`.partial()`); смена пароля — отдельный эндпоинт с отдельной схемой (`changePasswordSchema`), потому что она требует иного набора проверок;
- `UserListItem` / `UserDetail` — типы ответа. `passwordHash` не отдаётся никогда.

Права валидируй как элементы каталога, а не как `z.string()`: неизвестная строка в `user_permissions` — мусор, который потом молча отфильтрует `expandPermissions`.

### 2. Сервер: модуль `users`

`packages/server/src/modules/users/` по структуре из `_PATTERNS.md` (controller / service / repository / module / spec).

Эндпоинты, каждый с `@RequirePermissions` и `@UseGuards(SessionGuard, PermissionsGuard)` (+ `CsrfGuard` на мутациях):

| Метод | Путь | Право |
|---|---|---|
| GET | `/users` | `users.view` |
| GET | `/users/:id` | `users.view` |
| POST | `/users` | `users.create` |
| PATCH | `/users/:id` | `users.update` |
| POST | `/users/:id/password` | `users.update` |
| DELETE | `/users/:id` | `users.delete` |

Правила:

- **Подмножество прав.** При создании и изменении: `findExcessPermissions(dto.permissions, await permissions.getEffectivePermissions(actor))` — непусто → `AppException('permission.notSubset', { permissions: <список>, ... })`. В `params` положи и машинночитаемый список, и идентификаторы, если они уместны. Проверка обязана работать и когда права выдаются через `implies`: выдача `personas.bulk` оператором, у которого нет `personas.update`, должна отклоняться, потому что `bulk` тянет `update` за собой.
- **Логин уникален** — на уровне БД (`@unique` уже есть). Нарушение отлови и переведи в доменный код ошибки (заведи `user.loginTaken`, 409, с `login` в `params`), а не отдавай сырую ошибку Prisma.
- **Пароль** — `PasswordService.hash`. В ответ, лог и событие не попадает ни в каком виде.
- **Удаление** — физическое (`delete`), не soft. Soft-delete в проекте только у персон; для операторов история не требуется, а `UserPermission` и `Session` уйдут каскадом. `createdById` у созданных им пользователей обнулится (`SetNull`) — это спроектировано.
- **Сброс кэшей.** После изменения прав — `PermissionsService.invalidate(userId)`. После деактивации или удаления — закрыть все сессии пользователя (`session.deleteMany({ where: { userId } })`) и сбросить кэш сессий ([`SessionCacheService`](../../../packages/server/src/modules/auth/session-cache.service.ts)). Отключённый оператор обязан терять доступ немедленно: ради этого в проекте серверные сессии, а не JWT.
- **Транзакция.** Создание пользователя вместе с его правами — одна транзакция. Пользователь без прав, появившийся из-за сбоя на втором запросе, — рабочая учётка с неопределённым доступом.

Права всегда перезаписывай целиком (`deleteMany` + `createMany` в транзакции), а не вычисляй дельту: дельта — лишний код с теми же гонками.

### 3. Защита суперадмина

На этом шаге реализуй только то, что естественно ложится в CRUD: `isSuperadmin` нельзя выставить через API, права суперадмина нельзя изменить, удалить его нельзя. Полный набор из шести инвариантов с тестами — шаг 31; не пытайся закрыть их все здесь, но и не оставляй очевидную дыру.

### 4. Тесты

Integration на реальной БД (Prisma не мокать, откат транзакции — см. `_PATTERNS.md`):

- оператор с `users.create`, но без `personas.delete`, не может выдать `personas.delete` → `permission.notSubset`;
- то же через `implies`: выдача `personas.bulk` без собственного `personas.update` отклоняется;
- суперадмин выдаёт любое право из каталога;
- дублирующийся логин → `user.loginTaken`, 409;
- деактивация пользователя закрывает его сессии;
- изменение прав сбрасывает кэш: сразу после `PATCH` `getEffectivePermissions` отдаёт новый набор, не старый;
- `passwordHash` отсутствует в теле любого ответа (проверь явным тестом — регрессия здесь самая дорогая).

e2e — по образцу [`auth.controller.e2e.spec.ts`](../../../packages/server/src/modules/auth/auth.controller.e2e.spec.ts): каждый эндпоинт отвечает 403 без нужного права.

Помни про ловушку с `PrismaPromise` в `.rejects` (AGENTS.md, «Известные ловушки»).

## Ограничения

- Клиентский экран — шаг 32. Здесь только API.
- Аудит операций с пользователями не пиши: `AuditWriter` появится на шаге 35, события — на 33. Не изобретай временную запись в лог — она потом станет мусором.
- Никаких новых зависимостей (bcrypt, argon2 запрещены явно — только `Bun.password`).
- Пароль не логируется и не возвращается.

## Паттерны

- Структура модуля, ошибки, валидация — `_PATTERNS.md`.
- Каждый эндпоинт с `@RequirePermissions` — иначе упадёт матричный тест шага 79.
- `AppException` с кодом из реестра, голый `throw` запрещён.

## После

- `bun test` (зелёные)
- `bun run typecheck` (зелёные)
- Отметить `[x]` на шаге 30 в [PROGRESS.md](../PROGRESS.md)
- Коммит на русском с атрибуцией

## Примечание

Проверка подмножества прав — ключевой инвариант безопасности этапа: без неё любой, кто умеет создавать пользователей, повышает себе привилегии через подставную учётку. Тесты на неё важнее, чем на остальной CRUD.
