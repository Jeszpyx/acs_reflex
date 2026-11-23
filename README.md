# СКУД «Рефлекс»

Система контроля и управления доступом: сотрудники, карты, автономера, пин-коды и фото, группы доступа и
расписания, единый журнал событий, синхронизация с терминалами распознавания лиц iFlow/Hikvision по ISAPI.
Работает на Orange/Raspberry Pi, активируется оффлайн-лицензией с привязкой к железу.

**Стек:** Bun 1.4.2 · NestJS 12 · Prisma 7 · PostgreSQL 18 · React 19 · Mantine 9 · TanStack Query/Router · Zod 4

## Быстрый старт

Нужны [Bun](https://bun.sh) 1.4.2 и Docker (только для PostgreSQL).

```bash
bun install
cp .env.example .env                 # заполнить PIN_MASTER_KEY: openssl rand -base64 32
docker compose up -d                 # PostgreSQL 18
cd packages/server && bunx --bun prisma migrate dev && cd ../..
bun run dev:setup                    # активация для разработки + администратор admin/admin123
bun run dev                          # сервер :3000 + клиент :5173
```

Клиент: https://localhost:5173 · API: http://localhost:3000/api · Тесты: `bun run test` · Типы: `bun run typecheck`

Подробно — [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md).

## Структура

```
packages/
  shared/     коды ошибок, права, каталоги событий, Zod-схемы, тексты UI — общее для сервера и клиента
  server/     NestJS + Prisma: src/modules/* (feature-модули), prisma/ (схема и миграции)
  client/     React SPA: routes/, components/, api/, lib/
deploy/       systemd, nginx, postgres для Pi, сборка эталонного образа
firmware/     прошивка контроллера ESP32 (отдельный продукт, с сервером не связан)
scripts/      ui-check (скриншоты Playwright), предсжатие клиента
docs/         документация — ниже
```

## Документация

| Документ | О чём |
|---|---|
| [AGENTS.md](AGENTS.md) | Правила и запреты проекта — **обязательны** для людей и AI-агентов |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Стек, пакеты, рантайм, модули, инварианты |
| [docs/modules/](docs/modules/) | По файлу на модуль: что делает, API и права, зависимости |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | Таблицы, связи, ограничения БД, секреты |
| [docs/DATA_FLOW.md](docs/DATA_FLOW.md) | Потоки: запись → аудит → SSE, синхронизация терминалов, приём событий, вход, активация |
| [docs/PATTERNS.md](docs/PATTERNS.md) | Образцы кода: модуль, ошибки, транзакции, тесты, экран |
| [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) | Запуск, тесты, миграции, переменные окружения, ловушки |
| [docs/ui/DESIGN.md](docs/ui/DESIGN.md) | Дизайн-система интерфейса |
| [docs/adr/](docs/adr/README.md) | Архитектурные решения (24 ADR) |
| [docs/plan/](docs/plan/README.md) | План: решения с обоснованиями, фазы, приёмка, риски; [статус](docs/plan/PROGRESS.md) |
| [docs/licensing.md](docs/licensing.md) | Выпуск лицензионных ключей, смена оборудования |
| [docs/production.md](docs/production.md) | Подготовка партии устройств: эталонный образ, фабричная активация, сеть |
| [docs/iflow/](docs/iflow/) | Документация ISAPI производителя, коды событий, образцы ответов терминала |
| [firmware/reflex/README.md](firmware/reflex/README.md) | Контроллер ESP32: сборка, подключение, MQTT |

## Развёртывание

Сервер работает **вне Docker** (в Docker только PostgreSQL): ему нужен прямой доступ к `/proc` и `/sys` для
отпечатка оборудования. Схема — Postgres в Docker на `127.0.0.1`, сервер — systemd, снаружи — nginx на 443
(`deploy/`). Подготовка устройств — [docs/production.md](docs/production.md). Инструкция установщика и обновления
ПО — шаги 84 и 128 плана.
