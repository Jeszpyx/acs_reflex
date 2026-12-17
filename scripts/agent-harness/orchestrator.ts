import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runCodexStage } from './codex-adapter';
import { assertHostIsolation } from './host-isolation';
import { TaskStore, STAGES, type StageKey, type TaskRecord } from './task-store';

const LEASE_MS = 15 * 60_000;
const HEARTBEAT_MS = 20_000;
const MAX_CYCLES = 30;
const MAX_ARTIFACT_CONTEXT = 16_000;

export interface OrchestratorOptions {
  readonly store: TaskStore;
  readonly codexHome: string;
  readonly stateDirectory: string;
  readonly workerId: string;
  readonly auditDatabasePath?: string;
  readonly verifyHostIsolation?: typeof assertHostIsolation;
  readonly runStage?: typeof runCodexStage;
}

export class FeatureOrchestrator {
  private readonly store: TaskStore;
  private readonly codexHome: string;
  private readonly stateDirectory: string;
  private readonly workerId: string;
  private readonly auditDatabasePath: string;
  private readonly verifyHostIsolation: typeof assertHostIsolation;
  private readonly runStage: typeof runCodexStage;

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.codexHome = options.codexHome;
    this.stateDirectory = options.stateDirectory;
    this.workerId = options.workerId;
    this.auditDatabasePath = resolve(options.auditDatabasePath ?? join(options.stateDirectory, 'state.sqlite'));
    this.verifyHostIsolation = options.verifyHostIsolation ?? assertHostIsolation;
    this.runStage = options.runStage ?? runCodexStage;
  }

  async run(taskId: string): Promise<TaskRecord> {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(this.workerId)) throw new Error('workerId must be a safe identifier');
    const initialTask = this.store.get(taskId);
    if (!initialTask) throw new Error('task not found');
    if (!initialTask.worktreePath) throw new Error('task has no prepared worktree; run prepare first');
    const stateDirectory = resolve(this.stateDirectory);
    await this.verifyHostIsolation({ worktreePath: initialTask.worktreePath, codexHome: this.codexHome, stateDirectory });
    const stateRoot = await realpath(stateDirectory);

    for (let cycle = 0; cycle < MAX_CYCLES; cycle += 1) {
      const task = this.store.get(taskId);
      if (!task) throw new Error('task not found');
      if (task.status === 'accepted' || task.status === 'failed' || task.status === 'cancelled') return task;
      if (!task.worktreePath) throw new Error('task has no prepared worktree; run prepare first');

      const stages = this.store.stages(taskId);
      const acceptance = stages.find((stage) => stage.key === 'acceptance');
      if (acceptance?.status === 'pending' && stages.filter((stage) => stage.key !== 'acceptance').every((stage) => stage.status === 'passed')) {
        // Human/CI acceptance is deliberately not auto-approved by an agent.
        return task;
      }

      const claim = this.store.claimNext(taskId, this.workerId, LEASE_MS);
      if (!claim) return this.store.get(taskId)!;

      let result: Awaited<ReturnType<typeof runCodexStage>>;
      try {
        result = await this.runStage({
          worktreePath: task.worktreePath,
          codexHome: this.codexHome,
          stateDirectory: stateRoot,
          taskId: task.id,
          stageId: claim.stage.id,
          auditDatabasePath: this.auditDatabasePath,
          role: claim.stage.role,
          prompt: await this.buildPrompt(task, claim.stage.key, stateRoot),
          timeoutMs: 20 * 60_000,
          heartbeatIntervalMs: HEARTBEAT_MS,
          onHeartbeat: () => this.store.heartbeat(taskId, this.workerId, LEASE_MS),
        });
      } catch {
        this.store.completeStage(taskId, claim.stage.id, this.workerId, {
          exitCode: 1,
          errorCode: 'CODEX_ADAPTER_ERROR',
        });
        const failed = this.store.get(taskId)!;
        if (failed.status === 'blocked') return failed;
        return failed;
      }

      if (result.leaseLost) return this.store.get(taskId)!;

      const message = result.finalMessage ?? '';
      if (message) await this.saveArtifact(taskId, claim.stage.id, claim.stage.key, message, stateRoot);

      let errorCode: string | null = null;
      let restartFrom: StageKey | undefined;
      let exitCode = 0;
      const stageResult = parseStageResult(message);

      if (result.timedOut) {
        exitCode = 1;
        errorCode = 'CODEX_TIMEOUT';
      } else if (result.exitCode !== 0) {
        exitCode = 1;
        errorCode = `CODEX_EXIT_${result.exitCode}`;
      } else if (!stageResult) {
        exitCode = 1;
        errorCode = 'INVALID_STAGE_RESULT';
      } else if (stageResult.status === 'NEEDS_INPUT') {
        exitCode = 1;
        errorCode = 'HUMAN_INPUT_REQUIRED';
      } else if (stageResult.status === 'BLOCKED') {
        exitCode = 1;
        errorCode = blockedCode(claim.stage.key);
        const candidate = stageResult.restartFrom;
        restartFrom = candidate && STAGES.indexOf(candidate) <= STAGES.indexOf(claim.stage.key)
          ? candidate
          : defaultRestartStage(claim.stage.key);
      }

      this.store.completeStage(taskId, claim.stage.id, this.workerId, { exitCode, errorCode });
      const after = this.store.get(taskId)!;
      if (after.status === 'blocked') {
        if (errorCode === 'HUMAN_INPUT_REQUIRED') return after;
        this.store.startRepair(taskId, this.workerId, restartFrom);
        continue;
      }
      if (after.status !== 'queued') return after;
      // A successful stage releases its lease and queues the task. Continue the
      // lifecycle instead of returning after the first successful stage.
    }

    return this.store.get(taskId)!;
  }

  private async buildPrompt(task: TaskRecord, stage: StageKey, stateRoot: string): Promise<string> {
    const artifacts = this.store.artifacts(task.id);
    const previous: string[] = [];
    for (const artifact of artifacts.slice(-8)) {
      const file = resolve(stateRoot, artifact.relativePath);
      if (!isWithin(stateRoot, file)) throw new Error('artifact path escaped state directory');
      const body = await readFile(file, 'utf8').catch(() => '');
      if (body) previous.push(`## ${artifact.kind}\n${body.slice(0, MAX_ARTIFACT_CONTEXT)}`);
    }

    const roleInstructions: Record<StageKey, string> = {
      discovery: 'Исследуй код, ADR, AGENTS.md, существующие тесты и контракты. Ничего не изменяй. Выяви текущее поведение, связанные файлы, риски и неизвестное.',
      specification: 'Сформулируй проверяемую спецификацию и acceptance criteria. Не меняй продуктовые контракты самовольно. Если требуется решение владельца — верни NEEDS_INPUT.',
      planning: 'Составь пошаговый план с файлами, зависимостями, тестами и критериями. Не редактируй код.',
      test_design: 'Разработай тест-дизайн и добавь regression tests до реализации. Используй только синтетические данные.',
      implementation: 'Реализуй согласованную спецификацию минимальными изменениями. Сохраняй архитектуру ACS и все security invariants.',
      integration: 'Проведи интеграцию и доступные проверки через MCP run_check (typecheck, ui, docs, harness). Записывай точные результаты. Полные tests/DB/load/e2e выполняются внешним CI; не заявляй их успех до CI evidence. Не пытайся обходить sandbox или сетевые ограничения.',
      review: 'Ты независимый read-only Reviewer. Не исправляй код. Найди дефекты, нарушения безопасности, несовместимость и пробелы тестов. При блокирующих находках верни BLOCKED и укажи RESTART_FROM.',
      qa: 'Ты независимый read-only QA Verifier. Сверь критерии приёмки с diff и доступными доказательствами. Не полагайся на самоотчёт Implementer. Если обязательные проверки/CI не подтверждены, верни NEEDS_INPUT.',
      acceptance: 'Acceptance выполняется человеком после CI и review. Не принимай задачу автоматически.',
    };

    return [
      'Ты выполняешь один этап Agent Harness для существующего ACS-проекта Jeszpyx/acs_reflex.',
      'Соблюдай корневой AGENTS.md, OPERATING_RULES.md, docs/plan/AGENTS.md и каталоговые инструкции.',
      'Соблюдай ACS invariants: default deny, no secrets/biometrics in LLM/logs, no production operations, no real device mutations, no production migrations.',
      'Работай только в текущем выделенном Git worktree. Не изменяй main, не push, не commit, не merge, не запускай реальные команды терминалам.',
      'Для файлов используй MCP Tool Gateway: read_file и write_file. Shell read-only для всех ролей; не используй shell для редактирования файлов. Разрешённые локальные проверки запускай только через run_check (typecheck/ui/docs/harness).',
      'File scopes по умолчанию: packages/server/src, packages/client/src, packages/shared/src, docs (кроме docs/adr, docs/plan и AGENTS.md). Не меняй scripts, package manifests, CI, Prisma schema/migrations или deployment paths.',
      'Не добавляй зависимости без разрешения. Менеджер пакетов — Bun. Не ослабляй CI/test gates.',
      `ЗАДАЧА: ${task.request}`,
      `ЭТАП: ${stage}`,
      `ИНСТРУКЦИЯ ЭТАПА: ${roleInstructions[stage]}`,
      previous.length ? `ПРЕДЫДУЩИЕ АРТЕФАКТЫ:\n${previous.join('\n\n')}` : 'Предыдущих артефактов нет.',
      'ФОРМАТ ЗАВЕРШЕНИЯ: первая строка итогового ответа должна быть ровно одной из:',
      'RESULT: COMPLETE',
      'RESULT: BLOCKED',
      'RESULT: NEEDS_INPUT',
      'При BLOCKED добавь строку ERROR_CODE: <SHORT_CODE> и при необходимости RESTART_FROM: <stage_key>.',
      'При NEEDS_INPUT чётко опиши вопрос владельцу. Не возвращай COMPLETE, если этап фактически не выполнен.',
    ].join('\n\n');
  }

  private async saveArtifact(
    taskId: string, stageId: string, stage: StageKey, content: string, stateRoot: string,
  ): Promise<void> {
    const relativePath = `tasks/${taskId}/${stage}-${Date.now()}.md`;
    const fullPath = resolve(stateRoot, relativePath);
    if (!isWithin(stateRoot, fullPath)) throw new Error('artifact path escaped state directory');
    await mkdir(resolve(fullPath, '..'), { recursive: true, mode: 0o700 });
    await writeFile(fullPath, content, { mode: 0o600 });
    const sha256 = createHash('sha256').update(content).digest('hex');
    this.store.recordArtifact(taskId, stageId, stage, relativePath, sha256, this.workerId);
  }
}

type StageResult =
  | { readonly status: 'COMPLETE' }
  | { readonly status: 'BLOCKED'; readonly restartFrom?: StageKey }
  | { readonly status: 'NEEDS_INPUT' };

export function parseStageResult(message: string): StageResult | null {
  const firstLine = message.split('\n', 1)[0]?.trim();
  if (firstLine === 'RESULT: COMPLETE') return { status: 'COMPLETE' };
  if (firstLine === 'RESULT: NEEDS_INPUT') return { status: 'NEEDS_INPUT' };
  if (firstLine !== 'RESULT: BLOCKED') return null;
  const restartLine = message.split('\n').find((line) => line.startsWith('RESTART_FROM:'));
  const candidate = restartLine?.slice('RESTART_FROM:'.length).trim();
  const restartFrom = STAGES.find((stage) => stage === candidate);
  return { status: 'BLOCKED', ...(restartFrom ? { restartFrom } : {}) };
}

function blockedCode(stage: StageKey): string {
  return `${stage.toUpperCase()}_BLOCKED`;
}

function defaultRestartStage(stage: StageKey): StageKey {
  if (stage === 'review' || stage === 'qa' || stage === 'integration' || stage === 'acceptance') return 'implementation';
  if (stage === 'implementation') return 'test_design';
  return stage;
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
