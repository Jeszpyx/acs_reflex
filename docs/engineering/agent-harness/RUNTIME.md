# Agent Harness Runtime — текущая реализация

## Что уже исполняется в этой ветке

В scripts/agent-harness/ находится минимальное durable ядро состояния задач:

- SQLite через встроенный в Bun bun:sqlite; новых зависимостей нет.
- Реляционные таблицы для задач, этапов, зависимостей и append-only событий.
- Фиксированный граф Discovery → Specification → Planning → Test Design → Implementation → Integration → Review → QA → Acceptance.
- Атомарный claim через BEGIN IMMEDIATE, эксклюзивная lease на задачу и heartbeat.
- Истечение lease возвращает выполнявшийся этап в pending после перезапуска/потери worker.
- Фактический exit code этапа сохраняется; успешный этап нельзя получить без completeStage(..., exitCode: 0).
- Repair loop ограничен настройкой задачи; повтор того же error code дважды переводит задачу в failed.
- События защищены SQLite triggers от UPDATE/DELETE.
- CLI поддерживает create/show/prepare/run/claim/heartbeat/complete/repair/accept/cancel.
- FeatureOrchestrator запускает этапы последовательно через Codex, сохраняет redacted stage artifacts, поддерживает heartbeat и ограниченный repair loop.
- Review и QA выполняются отдельными read-only Codex sessions; блокирующие замечания возвращают цикл к реализации.
- Автоматический runner останавливается перед Acceptance. Завершить задачу можно только отдельной human-командой accept после проверки CI и review.
- GitWorktreeManager создаёт отдельную feature branch и linked worktree от проверенного full commit SHA; main checkout не переключается. Путь worktree хранится в task state.
- Required stdio MCP Tool Gateway: `read_file` для всех ролей, `write_file` только для Test Engineer/Implementation/Integration и фиксированный `run_check` (`typecheck`, `ui`, `docs`, `harness`) для Test Engineer/Implementation/Integration/QA. Все file operations проходят через `authorizeFileAccess`, configured file scopes, feature-branch prefix и deny rules для секретов, биометрии, production, миграций, ADR, plan и agent instructions.
- Текущие scopes — консервативный общий allowlist (`packages/*/src`, `docs` с deny paths), а не scopes, автоматически выведенные из task graph/плана. Per-task file ownership ещё не реализован.
- Codex shell остаётся read-only для всех ролей; прямое редактирование через shell не разрешено. `shell_environment_policy.inherit=none` передаёт shell только явные PATH/HOME/TMPDIR/LANG/NO_COLOR; CODEX_HOME и токены не передаются дочерним shell-командам. Это не запрещает чтение других файлов, видимых тому же OS user, поэтому отдельный user/VM без секретов всё ещё обязателен.
- Gateway не предоставляет произвольное выполнение команд, DB tests, migrations, deployment или device operations.

## Быстрый запуск

```bash
bun run agent:task create "Implement feature: ..." feat/my-feature
bun run agent:task show <task-id>
bun run agent:task prepare <task-id> <repository-root> <base-commit-sha>
bun run agent:task claim <task-id> worker-1
bun run agent:task heartbeat <task-id> worker-1
bun run agent:task complete <task-id> <stage-id> worker-1 0
```

По умолчанию база состояния находится в .agent-harness/state.sqlite (игнорируется Git). Другой путь задаётся через AGENT_HARNESS_DB.

Worker обязан обновлять lease, пока работает. Если процесс умер, следующий worker сможет забрать задачу после истечения lease. complete принимает только числовой exit code и короткий машинный error code; сырой stdout/stderr и секреты в базу состояния не записываются.

Для запуска полного цикла требуется отдельный linked worktree, установленный и аутентифицированный Codex CLI в отдельном CODEX_HOME с правами 0700, а также отдельный OS user/VM без production secrets. Переменная AGENT_HARNESS_ISOLATED_OS_USER=1 является явным подтверждением этой изоляции. Затем:

```bash
bun run agent:task run <task-id>
```

Runner выполняет Discovery → QA и останавливается на Acceptance. После того как человек проверил diff, PR и зелёный CI, он может подтвердить приёмку:

```bash
bun run agent:task accept <task-id> <worker-id> CONFIRM-CI-AND-REVIEW
```

Эта команда только фиксирует человеческую приёмку задачи; она не сливает PR и не запускает deployment.

## Codex CLI adapter (первый provider)

В scripts/agent-harness/codex-adapter.ts добавлен adapter для Codex CLI:

- Проверяет, что запуск идёт в отдельном Git worktree (файл .git), а не в основном checkout.
- Все роли запускаются с read-only sandbox.
- Test Engineer / Implementation / Integration получают scoped `write_file` через обязательный MCP Tool Gateway; Reviewer/QA/Explorer/Architect/Planner/Acceptance получают только `read_file`.
- MCP server обязателен (`required=true`): если он не запускается или отклоняет запрос, агент не получает fallback на workspace-write.
- Всегда задаются --ask-for-approval never, --ignore-user-config, --ephemeral и --json.
- Не используются --yolo, danger-full-access, --trust, user MCP servers или network enablement.
- stdout/stderr агента не передаются оркестратору; сохраняется только final message с базовой redaction.
- MCP gateway ограничивает чтение/запись 200 KiB на файл, выполняет атомарную замену, редактирует Authorization, PIN/password literal patterns и известные token patterns при чтении, отклоняет private keys, bearer/basic tokens и Authorization literals при записи; `run_check` использует sanitized env без `CODEX_HOME`, DB URLs или production credentials.
- Результаты MCP tool calls пока не сохраняются как отдельные append-only evidence records в TaskStore; текстовый ответ агента не заменяет независимую проверку.
- CODEX_HOME должен быть отдельным каталогом с правами 0700 и отдельной учётной записью Codex. Orchestrator отказывается запускать worker без явного env attestation AGENT_HARNESS_ISOLATED_OS_USER=1.

### Обязательная изоляция хоста

Codex sandbox ограничивает команды и запись, но нельзя считать его защитой от чтения произвольных файлов хоста. Поэтому adapter предназначен только для отдельного OS-пользователя/VM, у которого нет production secrets, SSH keys, cloud credentials, доступов к БД/устройствам или личных файлов. В его CODEX_HOME должна находиться только отдельная учётная запись Codex. В worktree не копировать .env и любые секреты. Если такой изоляции нет — не запускать автономные worker-ы.

Официальные параметры CLI и sandbox:
- https://learn.chatgpt.com/docs/cli/reference
- https://learn.chatgpt.com/docs/agent-approvals-security

Это provider adapter; FeatureOrchestrator использует его для последовательного запуска Discovery → QA, генерации prompts, хранения redacted artifacts и repair loop. Worktree создаётся отдельной командой prepare. Acceptance остаётся ручным.

## Чего эта версия пока НЕ делает

Это durable task-state engine, а не завершённый автономный агентный runtime:

- Не запускает параллельные LLM роли; FeatureOrchestrator выполняет последовательный workflow через Codex adapter. Адаптеров Cursor и Claude Code пока нет.
- Создаёт отдельные git worktrees, но пока не назначает и не enforce-ит file ownership между параллельными агентами.
- MCP Tool Gateway enforce-ит scoped file reads/writes и четыре фиксированные локальные проверки. Полные unit/integration/e2e/load tests с disposable DB, а также CI evidence, пока выполняются внешним CI; агент не получает произвольный запуск тестов/команд.
- Codex read-only sandbox и MCP gateway не заменяют отдельного OS user/VM и не гарантируют изоляцию чтения произвольных файлов хоста. OS-level isolation всё ещё обязательна.
- Reviewer и QA запускаются отдельными read-only Codex sessions, но это не независимые модели/провайдеры и не отдельные worktrees.
- Не предоставляет human-approval UI/flow для migrations, production, deployment и устройств.

До появления проверенного sandbox/Tool Gateway нельзя считать эту версию достаточной для автономного запуска агента с доступом к рабочей машине. Использовать ядро пока можно для хранения состояния и ручного/внешнего worker orchestration в безопасной среде.

## Следующие обязательные компоненты

1. Расширить allowlisted command gateway: запуск unit/integration/e2e/load tests только через disposable test DB, resource caps и реальные exit codes; никаких произвольных shell-команд.
2. Durable audit/evidence для каждого MCP tool call и проверяемые GitHub Actions results, привязанные к точному commit SHA; обязательные checks должны подтверждаться до human acceptance.
3. Отдельные независимые Reviewer/QA providers или модели, evidence binding и отдельные read-only worktrees.
4. Параллельный task graph с file ownership, лимитами ресурсов и concurrency tests.
5. Durable approvals для DB migrations, production, deployment и устройств, привязанные к точному действию, устройству/окружению, параметрам, expiry и одноразовому использованию.
6. Recovery/lease tests, MCP protocol integration tests, sandbox escape tests, secret-redaction tests.
7. Пилотная функция в отдельной ветке и human acceptance.

Никакой PR не сливается автоматически. Production, миграции и реальные команды терминалам остаются human-gated.