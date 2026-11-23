# ADR-0002: Декораторы NestJS на Bun — обязательные опции в корневом tsconfig

- **Дата:** 2026-09-21
- **Статус:** принято
- **Шаг:** 3 (GATE)

## Контекст

NestJS использует **legacy-декораторы** TypeScript с сигнатурой `(target, key, descriptor)`, а не стандартные декораторы TC39. Это требует `experimentalDecorators: true` и `emitDecoratorMetadata: true`.

При проверке обнаружилось: **Bun ищет `tsconfig.json` относительно текущего рабочего каталога, а не относительно запускаемого файла.**

Запуск из каталога пакета работал:

```bash
cd packages/server && bun run src/main.ts    # OK
```

Запуск из корня репозитория падал:

```bash
bun run packages/server/src/main.ts
# TypeError: undefined is not an object (evaluating 'descriptor.value')
#   at @nestjs/common/decorators/http/request-mapping.decorator.js:12:53
```

Причина: из корня подхватывался корневой `tsconfig.json`, где опций декораторов не было. Bun применял трансформацию TC39, а NestJS ожидал legacy-сигнатуру — отсюда `descriptor === undefined`.

## Решение

Продублировать `experimentalDecorators` и `emitDecoratorMetadata` **в корневом `tsconfig.json`**, а не только в `packages/server/tsconfig.json`.

## Обоснование

Опора на «запускай из правильного каталога» — хрупкое соглашение. Его нарушит любой из сценариев: запуск теста из корня, команда в CI, агент, работающий из корня репозитория. Диагностическое сообщение при этом уводит в сторону — выглядит как баг NestJS или несовместимость версий.

Опции в корне безвредны для `shared` и `client`: они лишь разрешают синтаксис, который там не используется.

## Последствия

- Корневой `tsconfig.json` содержит комментарий с объяснением — удалять эти опции нельзя.
- Симптом занесён в `AGENTS.md` как известная ловушка.
- При добавлении новых пакетов опции наследуются автоматически.

## Проверка

Обе команды должны поднимать сервер:

```bash
bun run packages/server/src/main.ts      # из корня
cd packages/server && bun run src/main.ts # из пакета
```

## Что ещё проверено на этом шаге

Работает на Bun 1.4.2 + NestJS 12.0.3:

- DI через конструктор, транзитивно (контроллер → сервис → репозиторий)
- `@Module`, `@Injectable`, `@Controller`
- Декораторы маршрутов `@Get` с параметрами пути
- Декораторы параметров `@Param`, `@Query`
- `emitDecoratorMetadata` — типы параметров конструктора доступны в рантайме
