# ADR-0054: Cursor-workflow Agent Harness не подменяет Codex runtime

- **Дата:** 2026-12-17
- **Статус:** принято
- **Шаг:** вне плана этапа; первая версия Harness в Cursor

## Контекст

Durable task state, Codex adapter, worktrees и MCP gateway уже реализованы незамёрженным стеком PR #9–#29.
Пользовательский путь нужен в Cursor, с утверждением спецификации, RED/GREEN и запретом обхода политики промптом.
Каталог `agent --list-models` не содержит `xai/grok-4.7`. Отдельной VM на Windows нет.

## Решение

Один `TaskStore`. Workflow `legacy` не меняется. Workflow `cursor-v1` добавляет человеческие ворота и детерминированные стадии тестов.
Модели задаются в `scripts/agent-harness/model-config.ts`. Не фиксируем их ID в ADR: фактическая доступность определяется каталогом CLI, а модель этапа — конфигурацией конкретной роли.
Cursor CLI запускается в `--mode ask` без `--force`/`--yolo`. Запись файла делает orchestrator после `authorizeFileAccess`.
Фактическая модель сохраняется только из JSON CLI. IDE-чат репозиторий не переключает.

## Последствия

Первая версия не является OS-sandbox и не считается production-ready.
Параллельные задачи не поддерживаются. Linux host policy по-прежнему обязательна только для Codex `run`.
