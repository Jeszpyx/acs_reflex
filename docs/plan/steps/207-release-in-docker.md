# Шаг 207. Сборка выпуска в Docker и документация

**Этап:** вне плана · **Зависит от:** [206] · **Тип:** выпуск + документация · [ADR-0039](../../adr/0039-memory-profile-by-board.md)

## Что сделать

1. `build-release.sh --docker`: проверки и `git archive` — на ПК; зависимости и сборка — в `oven/bun:1.4.2`,
   `--platform linux/arm64`, во временном каталоге контейнера (`--build-only`); сумма и подпись — на ПК. В Git Bash —
   `MSYS_NO_PATHCONV=1` и `cygpath -w` для `-v`; на Linux — `--user` своего uid.
2. Документация: `production.md` («Платы с 1–2 ГБ», `--docker`), AGENTS.md и ARCHITECTURE («Целевое железо»),
   README плана, `.env.example` (`MEMORY_PROFILE`), реестр ADR.

## Проверка

`--build-only` в контейнере arm64 на машине разработки (Windows, Docker Desktop) — пакет собирается.
