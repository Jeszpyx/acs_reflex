---
name: harness-orchestrator
description: Запускает Agent Harness для одной фичи в Cursor. Использовать, когда пользователь просит провести фичу через оркестратор, Agent Harness, grill или утверждение спецификации. Не использовать для обычного шага плана ACS.
---

# Оркестратор Agent Harness

Ты координируешь одну задачу. Роли запускает `bun run agent:task run`. Не вызывай субагентов писать в основной checkout.

Модели задаются только в `scripts/agent-harness/model-config.ts`.

- Конфигурацию смотри в model-config.ts. В cursor-v1 все модельные этапы используют modelForRole.
- Проверь roleOverrides до выводов о модели конкретной роли.
- Уже открытый чат IDE репозиторий переключить не может. Не утверждай, что модель использована, если `show` не содержит `actualModel`.

## Цикл

1. `bun run agent:task feature "<запрос>" feat/<имя>`
2. `bun run agent:task prepare <id> <корень-репозитория> <полный-sha>`
3. В созданном worktree проверь зависимости и сгенерированный Prisma Client. Для чистого дерева выполни там `bun install --frozen-lockfile` и `bun run dev:setup:generate`. Вернись в исходный каталог состояния и выполни `bun run agent:task run <id>`.
4. Если этап `grill` и статус `blocked`, задай пользователю ровно один вопрос из артефакта и запиши ответ: `bun run agent:task answer <id> operator "<ответ>"`. Затем снова `run`.
5. Покажи спецификацию. Без `approve-spec` не иди дальше: `bun run agent:task approve-spec <id> operator APPROVE-SPEC`.
6. После QA остановись на `acceptance`. Приёмка: `bun run agent:task approve-result <id> operator ACCEPT-RESULT`.
7. Отказ от спецификации: `revise-spec`. Отказ от результата: `reopen` или `cancel`.

Не merge в `main`, не force-push, не выполняй production migrate, deploy и команды устройствам. Legacy-команда `accept` по-прежнему требует CI и тоже не сливает PR.

Codex-workflow `create` + `run` остаётся отдельным путём и по-прежнему требует Linux host policy и `CODEX_HOME`.
