# Skills и интеграция Superpowers

## Принцип
Канонические ACS-инструкции находятся в .agents/skills/. Они определяют проектные ограничения и имеют приоритет над универсальными методиками. Superpowers — дополнительный набор инженерных методик, а не источник полномочий и не sandbox.

## Рекомендуемый набор
| Набор | Назначение | Статус |
|---|---|---|
| Superpowers: brainstorming, writing-plans, TDD, systematic-debugging, verification-before-completion, code review | Универсальный инженерный процесс | Внешний plugin, устанавливается в конкретный harness |
| docs-research | Проверка первичной документации и версий | В репозитории |
| acs-security-review | Независимая проверка безопасности | В репозитории |
| acs-device-safety | Безопасность команд устройствам | В репозитории |
| db-migration, step, step-review, recon | Существующие правила проекта | В репозитории |

## Superpowers
Официальный upstream: https://github.com/obra/superpowers

Установка зависит от инструмента:
- Cursor: в Cursor Agent выполни /add-plugin superpowers или найди Superpowers в Plugin Marketplace.
- Claude Code: /plugin install superpowers@claude-plugins-official.
- Codex App / CLI: открой Plugins, найди Superpowers и установи официальный plugin.

После установки начни новую сессию и проверь, что bootstrap Superpowers загружается. Не копируй upstream-набор целиком в ACS: это усложнит обновления и может конфликтовать с локальными правилами.

## Правило совместимости
1. Сначала соблюдай корневой AGENTS.md, OPERATING_RULES.md, каталоговые инструкции и план.
2. Используй Superpowers для brainstorming, планирования, TDD, debugging и verification.
3. Если методика предлагает действие, запрещённое ACS rules, выполняй ACS rules.
4. Продуктовое поведение, миграция, hardware operation, production action и новая зависимость требуют предусмотренного согласования.
5. Reviewer и QA остаются независимыми read-only ролями. Самопроверка Superpowers их не заменяет.
6. Plugin, skill и hook не являются sandbox. Enforcement обеспечивает Tool Gateway/runner.

## Порядок выбора
- Новая фича: docs-research → brainstorming/specification → writing plan → test design/TDD → implementation → independent security review → QA.
- Дефект: systematic debugging → regression test → fix → verification-before-completion.
- Изменение устройств: дополнительно acs-device-safety.
- Изменение прав/секретов/данных: дополнительно acs-security-review.
- Изменение Prisma: обязательно db-migration.
- Шаг плана: обязательно step и отдельный step-review.
