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
- Required stdio MCP Tool Gateway: `read_file` для всех ролей, `write_file` только для Test Engineer/Implementation/Integration и фиксированный `run_check` (`typecheck`, `ui`, `docs`, `harness`) для Test Engineer/Implementation/Integration/QA. Все file operations проходят через `authorizeFileAccess`, file scopes, feature-branch prefix и deny rules для секретов, биометрии, production, миграций, ADR, plan и agent instructions.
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

Для запуска полного цикла требуется отдельный unprivileged Linux OS user/VM без production secrets, установленный и аутентифицированный Codex CLI в отдельном CODEX_HOME с правами 0700, а также root-owned host policy `/etc/acs-agent-harness/isolation.json`. Старый флаг `AGENT_HARNESS_ISOLATED_OS_USER=1` удалён: переменная окружения не является доказательством изоляции. Runner проверяет root ownership и write permissions policy, effective UID/GID процесса, канонические каталоги worktree/CODEX_HOME/state и точный Git common directory. При отсутствии или несоответствии policy запуск завершается отказом. Затем:

```bash
bun run agent:task run <task-id>
```

Runner выполняет Discovery → QA и останавливается на Acceptance. После того как человек проверил diff, PR и зелёный CI, он может подтвердить приёмку:

```bash
bun run agent:task accept <task-id> <worker-id> CONFIRM-CI-AND-REVIEW
```

Эта команда только фиксирует человеческую приёмку задачи; она не сливает PR и не запускает deployment. Перед приёмкой CLI проверяет чистоту worktree, точное совпадение branch и HEAD SHA, наличие ровно одного открытого PR для этой ветки, совпадение PR head SHA и последний workflow `CI` для того же SHA с успешными завершёнными jobs. Evidence сохраняется в `harness_artifacts` с SHA-256 и JSON-файлом в state directory. Изменение worktree во время сетевой проверки отменяет приёмку.

Для проверки нужны переменные окружения `AGENT_HARNESS_GITHUB_REPO=owner/repository` и `AGENT_HARNESS_GITHUB_TOKEN` (либо `GH_TOKEN`/`GITHUB_TOKEN`) с read-only правами GitHub Actions и Pull Requests. Токен используется только CLI-процессом при ручной команде `accept`; Codex adapter и MCP Gateway не получают его в своём environment. Не добавлять токен в task request, файлы репозитория или логи.


### Root-owned host policy

Файл `/etc/acs-agent-harness/isolation.json` создаётся администратором вручную, не агентом. Он не содержит секретов. Пример структуры (значения заменить фактическими абсолютными путями и UID/GID worker-пользователя):

```json
{
  "version": 1,
  "workerUid": 1201,
  "workerGid": 1201,
  "worktreeRoot": "/srv/acs-agent/.acs-reflex-agent-worktrees",
  "codexHomeRoot": "/srv/acs-agent/codex",
  "stateRoot": "/srv/acs-agent/state",
  "gitCommonDir": "/srv/acs_reflex/.git"
}
```

Требования: файл и каталог `/etc/acs-agent-harness` принадлежат root и не writable для group/other; `worktreeRoot`, `codexHomeRoot` и `stateRoot` принадлежат worker UID и имеют mode `0700`; `gitCommonDir` указывает на `.git` именно разрешённого checkout. Фактические `CODEX_HOME` и `AGENT_HARNESS_STATE_DIR` должны находиться внутри соответствующих корней. Нельзя копировать этот пример как готовые значения: UID/GID и пути необходимо сверить на целевой машине.

## Codex CLI adapter (первый provider)

В scripts/agent-harness/codex-adapter.ts добавлен adapter для Codex CLI:

- Проверяет, что запуск идёт в отдельном Git worktree (файл .git), а не в основном checkout.
- Все роли запускаются с read-only sandbox.
- Test Engineer / Implementation / Integration получают scoped `write_file` через обязательный MCP Tool Gateway; Reviewer/QA/Explorer/Architect/Planner/Acceptance получают только `read_file`.
- MCP server обязателен (`required=true`): если он не запускается или отклоняет запрос, агент не получает fallback на workspace-write.
- Всегда задаются --ask-for-approval never, --ignore-user-config, --ephemeral и --json.
- Не используются --yolo, danger-full-access, --trust, user MCP servers или network enablement.
- stdout/stderr агента не передаются оркестратору; сохраняется только final message с базовой redaction.
- MCP gateway ограничивает чтение/запись 200 KiB на файл, выполняет атомарную замену, редактирует Authorization, PIN/password literal patterns и известные token patterns при чтении, отклоняет private keys, bearer/basic tokens и Authorization literals при записи; `run_check` использует sanitized env без `CODEX_HOME`, DB URLs или production credentials. Дополнительно redacts ISAPI `UserInfo`, `FaceDataRecord`, `FaceInfo`, `CardInfo`, face/image/base64 payloads и identity fields перед возвратом содержимого или вывода модели.
- Каждый MCP tool call пишет `tool.requested` и `tool.succeeded`/`tool.denied` в append-only `harness_events`; фиксируются только role/tool/resource/outcome/timestamp, не содержимое файлов и не вывод проверок. Если журнал недоступен, gateway fail-closed и не выполняет действие.
- Planning обязан выдать блок `FILE_SCOPE_BEGIN` / `FILE_SCOPE_END` с точными repository-relative файлами. Orchestrator проверяет каждый путь через ACS file policy; write-capable stages получают только этот список, максимум 100 файлов. Каталоги и wildcard scope не принимаются. Отсутствующий/некорректный scope блокирует запись и возвращает задачу на пересмотр плана. MCP Gateway без явно переданного scope запрещает все записи.
- Tool call intent/outcome сохраняются в append-only task event journal; stdout/stderr и содержимое файлов в журнал не записываются. Само наличие записи о tool call не заменяет проверку exit code, CI evidence или независимое ревью.
- CODEX_HOME должен быть отдельным каталогом с правами 0700 и отдельной учётной записью Codex. Перед запуском Codex adapter проверяет environment родительского процесса и отказывается стартовать при наличии token/password/API key, DB, cloud, SSH, Docker, Git credential-helper, SMTP, Hikvision/ISAPI и других чувствительных переменных. GitHub token разрешён только в отдельном CLI вызове `accept`, который не запускает агента.

### Обязательная изоляция хоста

Codex sandbox ограничивает команды и запись, но нельзя считать его защитой от чтения произвольных файлов хоста. Поэтому adapter предназначен только для отдельного OS-пользователя/VM, у которого нет production secrets, SSH keys, cloud credentials, доступов к БД/устройствам или личных файлов. Root-owned policy проверяет identity и разрешённые каталоги, но сама по себе не создаёт mount/network namespace и не доказывает отсутствие иных доступных файлов. Для production-grade host boundary всё ещё требуется отдельная VM или контейнер с минимальными read-only mounts, без Docker socket, host credentials и доступа к production networks. В `CODEX_HOME` должна находиться только отдельная учётная запись Codex. В worktree не копировать `.env` и любые секреты. Если такой среды нет — автономные worker-ы не запускать.

Официальные параметры CLI и sandbox:
- https://learn.chatgpt.com/docs/cli/reference
- https://learn.chatgpt.com/docs/agent-approvals-security

Это provider adapter; FeatureOrchestrator использует его для последовательного запуска Discovery → QA, генерации prompts, хранения redacted artifacts и repair loop. Worktree создаётся отдельной командой prepare. Acceptance остаётся ручным.

## Чего эта версия пока НЕ делает

Это durable task-state engine, а не завершённый автономный агентный runtime:

- Не запускает параллельные LLM роли; FeatureOrchestrator выполняет последовательный workflow через Codex adapter. Адаптеров Cursor и Claude Code пока нет.
- Создаёт отдельные git worktrees, но пока не назначает и не enforce-ит file ownership между параллельными агентами.
- MCP Tool Gateway enforce-ит read-only file access с path/content redaction, exact-file writes и четыре фиксированные локальные проверки. Полные unit/integration/e2e/load tests с disposable DB, а также CI evidence, пока выполняются внешним CI; агент не получает произвольный запуск тестов/команд.
- Codex read-only sandbox и MCP gateway не заменяют отдельного OS user/VM и не гарантируют изоляцию чтения произвольных файлов хоста. OS-level isolation всё ещё обязательна.
- Reviewer и QA запускаются отдельными read-only Codex sessions, но это не независимые модели/провайдеры и не отдельные worktrees.
- Не предоставляет human-approval UI/flow для migrations, production, deployment и устройств.

До появления проверенного sandbox/Tool Gateway нельзя считать эту версию достаточной для автономного запуска агента с доступом к рабочей машине. Использовать ядро пока можно для хранения состояния и ручного/внешнего worker orchestration в безопасной среде.

## Следующие обязательные компоненты

1. Расширить allowlisted command gateway: запуск unit/integration/e2e/load tests только через disposable test DB, resource caps и реальные exit codes; никаких произвольных shell-команд.
2. Дополнить acceptance проверкой repository branch-protection/required-checks policy и подписанной/внешней provenance для артефактов, если эти гарантии потребуются deployment pipeline.
3. Отдельные независимые Reviewer/QA providers или модели, evidence binding и отдельные read-only worktrees.
4. Параллельный task graph с file ownership, лимитами ресурсов и concurrency tests.
5. Durable approvals для DB migrations, production, deployment и устройств, привязанные к точному действию, устройству/окружению, параметрам, expiry и одноразовому использованию.
6. Recovery/lease tests, MCP protocol integration tests, sandbox escape tests, secret-redaction tests.
7. Пилотная функция в отдельной ветке и human acceptance.

Никакой PR не сливается автоматически. Production, миграции и реальные команды терминалам остаются human-gated.

## Cursor workflow `cursor-v1`

Пользовательский путь первой версии не заменяет Codex runtime. Команда `feature` создаёт одну активную задачу с графом discovery → grill → domain modeling → specification → человеческое утверждение спецификации → planning → test design → RED → implementation → GREEN → refactor → integration → review → security review → QA → человеческая приёмка.

```bash
bun run agent:task feature "Добавь чистую функцию" feat/sum-helper
bun run agent:task prepare <task-id> <repository-root> <base-commit-sha>
bun run agent:task run <task-id>
bun run agent:task answer <task-id> operator "ответ на один вопрос"
bun run agent:task approve-spec <task-id> operator APPROVE-SPEC
bun run agent:task approve-result <task-id> operator ACCEPT-RESULT
```

`run` для `cursor-v1` не требует `/etc/acs-agent-harness/isolation.json` и не считает это изоляцией. Модели задаются только в `scripts/agent-harness/model-config.ts`. Для каждого этапа применяется modelForRole, по умолчанию auto. Точную конфигурацию и результаты проб см. в model-config.ts. Фактическая модель пишется в `harness_model_runs` только если JSON процесса `agent` её вернул. Открытый чат IDE этим файлом не переключается. Проба `agent -p --mode ask --output-format json --model auto` 2026-12-17 завершилась с exit code 0 и полем `result`, но без поля модели: в таком ответе `actualModel` остаётся пустым.

Адаптер передаёт `--mode ask` и не передаёт `--force` или `--yolo`. `--sandbox enabled` добавляется только на Linux и macOS: на Windows CLI отвечает, что sandbox недоступен. Текст `FILE_WRITE` применяет orchestrator после file policy. RED и GREEN запускают allowlist `bun test <файл.spec.ts>` и сохраняют exit code. В чистой копии нет `.cursor/hooks.json`. Наличие cursor-policy.ts не подтверждает, что IDE подключила защитный хук. Проверьте конфигурацию и журнал событий в своём окружении. Это не VM и не замена MCP gateway для Codex.

При `approve-result` хеш отчёта QA и отпечаток проверенного worktree должны совпасть. Если дерево изменилось или задача была проверена до появления отпечатка, повторите проверку, прежде чем принимать результат.

До утверждения спецификации в контексте остаются вопросы и ответы оператора. На последующих этапах
оркестратор передаёт утверждённую спецификацию, актуальный план и сводку последних шести запусков проверок.
План сверяется с сохранённым SHA-256 и при чтении команды тестирования. QA указывает для каждого
критерия сценарий, подтверждающий тест и фактический результат. Если доказательств недостаточно,
возвращает задачу на проектирование тестов.
