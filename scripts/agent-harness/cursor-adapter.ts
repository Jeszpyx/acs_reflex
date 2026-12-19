import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CursorStageKey, StageRole } from './task-store';
import { HARNESS_MODEL_CONFIG } from './model-config';

export interface CursorStageRequest {
  readonly worktreePath: string;
  readonly taskId: string;
  readonly stageId: string;
  readonly stage: CursorStageKey;
  readonly role: StageRole;
  readonly prompt: string;
  readonly fileScopes: readonly string[];
  readonly requestedModel: string;
  readonly timeoutMs: number;
  readonly onHeartbeat: () => void;
}

export interface CursorStageResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly finalMessage: string | null;
  readonly leaseLost: boolean;
  readonly actualModel: string | null;
  readonly actualModelSource: 'cursor_cli' | null;
}

export function cursorSandboxAvailable(platform = process.platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

export function buildCursorAgentArgs(model: string, platform = process.platform): string[] {
  if (model === 'xai/grok-4.7' || model === 'grok-4.7') {
    throw new Error('model id is not in the Cursor CLI catalog; use model-config.ts');
  }
  return [
    '--workspace', '.',
    '-p',
    '--output-format', 'json',
    '--mode', 'ask',
    ...(cursorSandboxAvailable(platform) ? ['--sandbox', 'enabled'] as const : []),
    '--trust',
    '--model', model,
    'Read and follow .agent-harness/stage-prompt.md. Put the required final message in your reply.',
  ];
}

export function buildOrchestratorLaunchArgs(platform = process.platform): string[] {
  return buildCursorAgentArgs(HARNESS_MODEL_CONFIG.orchestrator.model, platform);
}

export function parseCursorCliOutput(stdout: string): { readonly message: string | null; readonly actualModel: string | null } {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const message = stringField(parsed, 'result') ?? stringField(parsed, 'text') ?? stringField(parsed, 'message');
      const actualModel = stringField(parsed, 'model') ?? stringField(parsed, 'model_id') ?? stringField(parsed, 'modelId');
      if (message != null || actualModel != null) return { message: message ?? null, actualModel };
    } catch {
      // Следующий кандидат может быть обычным текстом, а не JSON.
    }
  }
  return { message: trimmed || null, actualModel: null };
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  return typeof field === 'string' && field.trim() ? field : null;
}

export async function runCursorStage(input: CursorStageRequest): Promise<CursorStageResult> {
  const args = input.requestedModel === HARNESS_MODEL_CONFIG.orchestrator.model
    ? buildOrchestratorLaunchArgs()
    : buildCursorAgentArgs(input.requestedModel);
  if (args.includes('--force') || args.includes('--yolo') || args.includes('--always-approve')) {
    throw new Error('cursor adapter must not disable safety prompts');
  }
  const promptPath = join(input.worktreePath, '.agent-harness', 'stage-prompt.md');
  await mkdir(join(input.worktreePath, '.agent-harness'), { recursive: true });
  await writeFile(promptPath, input.prompt, { mode: 0o600 });
  const executable = process.env.CURSOR_AGENT_BIN || Bun.which('agent');
  if (!executable) throw new Error('Cursor agent CLI is not installed');
  const file = executable.toLowerCase().endsWith('.cmd') || executable.toLowerCase().endsWith('.bat');
  const command = file ? (process.env.ComSpec ?? 'cmd.exe') : executable;
  const commandArgs = file ? ['/d', '/s', '/c', executable, ...args] : args;
  const child = Bun.spawn([command, ...commandArgs], {
    cwd: input.worktreePath,
    env: sanitizedEnv(),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  let leaseLost = false;
  let timedOut = false;
  const heartbeat = setInterval(() => {
    try {
      input.onHeartbeat();
    } catch {
      leaseLost = true;
      child.kill();
    }
  }, 20_000);
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, input.timeoutMs);
  try {
    const [exitCode, stdout] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
    ]);
    if (leaseLost) return { exitCode: 1, timedOut: false, finalMessage: null, leaseLost: true, actualModel: null, actualModelSource: null };
    const parsed = parseCursorCliOutput(stdout.slice(-200_000));
    return {
      exitCode: timedOut ? 124 : exitCode,
      timedOut,
      finalMessage: parsed.message,
      leaseLost: false,
      actualModel: parsed.actualModel,
      actualModelSource: parsed.actualModel ? 'cursor_cli' : null,
    };
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timer);
  }
}

function sanitizedEnv(): Record<string, string> {
  const env: Record<string, string> = { NO_COLOR: '1' };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC', 'LANG']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}
