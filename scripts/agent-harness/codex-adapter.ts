import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StageRole } from './task-store';
import { assertHostIsolation } from './host-isolation';

export interface CodexRunInput {
  readonly worktreePath: string;
  /** Dedicated CODEX_HOME. It must contain only the agent account's Codex auth/config, never ACS secrets. */
  readonly codexHome: string;
  readonly stateDirectory: string;
  readonly taskId: string;
  readonly stageId: string;
  readonly auditDatabasePath: string;
  readonly role: StageRole;
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly onHeartbeat?: () => void;
  readonly heartbeatIntervalMs?: number;
}

export interface CodexRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly finalMessage: string | null;
  readonly leaseLost: boolean;
}

const MAX_FINAL_MESSAGE = 100_000;
const DEFAULT_TIMEOUT_MS = 20 * 60_000;

/**
 * Codex CLI adapter. Shell runs read-only for every role. Scoped writes are
 * available only through the required ACS MCP Tool Gateway; user MCP servers,
 * network access and full-filesystem sandbox modes are never enabled.
 */
export async function runCodexStage(input: CodexRunInput): Promise<CodexRunResult> {
  if (!input.prompt.trim() || input.prompt.length > 100_000) throw new Error('prompt must be non-empty and at most 100 KB');
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30 * 60_000) {
    throw new Error('timeoutMs must be between 1000 and 1800000');
  }

  const worktree = await assertGitWorktree(input.worktreePath);
  await assertNoSensitiveFiles(worktree);
  const codexHome = await assertPrivateDirectory(input.codexHome);
  if (isWithin(worktree, codexHome) || isWithin(codexHome, worktree)) {
    throw new Error('CODEX_HOME and worktree must be separate directories');
  }

  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(input.taskId) || !/^[A-Za-z0-9._:-]{1,80}$/.test(input.stageId)) {
    throw new Error('taskId and stageId must be safe identifiers for gateway audit');
  }
  const auditDatabasePath = resolve(input.auditDatabasePath);
  const stateDirectory = resolve(input.stateDirectory);
  const stateReal = await realpath(stateDirectory);
  if (isWithin(worktree, stateReal)) throw new Error('Harness state directory must be outside the agent worktree');
  await assertHostIsolation({ worktreePath: worktree, codexHome, stateDirectory: stateReal });

  const executable = Bun.which('codex');
  if (!executable) throw new Error('Codex CLI is not installed or not available on PATH');

  const outputPath = resolve(stateReal, `codex-${randomUUID()}.md`);
  const shellHome = resolve(stateReal, `shell-home-${randomUUID()}`);
  await mkdir(join(shellHome, 'tmp'), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(shellHome, 0o700);
  const env = isolatedEnvironment(codexHome, executable);
  const args = buildCodexArgs(worktree, outputPath, input.role, shellHome, env.PATH ?? '/usr/bin:/bin', {
    databasePath: auditDatabasePath,
    stateRoot: stateReal,
    taskId: input.taskId,
    stageId: input.stageId,
  });
  const startedAt = performance.now();
  const child = Bun.spawn([executable, ...args], {
    cwd: worktree,
    env,
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });

  let timedOut = false;
  let leaseLost = false;
  const heartbeatIntervalMs = input.heartbeatIntervalMs ?? 20_000;
  if (input.onHeartbeat && (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1_000 || heartbeatIntervalMs > 60_000)) {
    child.kill();
    throw new Error('heartbeatIntervalMs must be between 1000 and 60000');
  }
  const heartbeat = input.onHeartbeat ? setInterval(() => {
    try { input.onHeartbeat!(); } catch { leaseLost = true; child.kill(); }
  }, heartbeatIntervalMs) : null;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);

  try {
    child.stdin.write(input.prompt);
    child.stdin.end();
    const exitCode = await child.exited;
    const finalMessage = await readFile(outputPath, 'utf8').catch(() => null);
    return {
      exitCode: leaseLost ? 125 : exitCode,
      timedOut,
      leaseLost,
      durationMs: Math.round(performance.now() - startedAt),
      finalMessage: finalMessage === null ? null : redact(finalMessage.slice(0, MAX_FINAL_MESSAGE)),
    };
  } finally {
    clearTimeout(timeout);
    if (heartbeat) clearInterval(heartbeat);
    await rm(outputPath, { force: true });
    await rm(shellHome, { recursive: true, force: true });
  }
}

export interface GatewayAuditContext {
  readonly databasePath: string;
  readonly stateRoot: string;
  readonly taskId: string;
  readonly stageId: string;
}

export function buildCodexArgs(
  worktree: string, outputPath: string, role: StageRole,
  shellHome = '/tmp/acs-agent-shell-home', shellPath = process.env.PATH ?? '/usr/bin:/bin',
  audit?: GatewayAuditContext,
): string[] {
  const scopes = JSON.stringify([
    'packages/server/src',
    'packages/client/src',
    'packages/shared/src',
    'docs',
  ]);
  return [
    'exec',
    '--cd', worktree,
    '--sandbox', 'read-only',
    '--ask-for-approval', 'never',
    '--ignore-user-config',
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'mcp_servers.acs_gateway.command=' + JSON.stringify(process.execPath),
    '-c', 'mcp_servers.acs_gateway.args=' + JSON.stringify(['scripts/agent-harness/mcp-server.ts']),
    '-c', 'mcp_servers.acs_gateway.cwd=' + JSON.stringify(worktree),
    '-c', 'mcp_servers.acs_gateway.env.HARNESS_ROLE=' + JSON.stringify(role),
    '-c', 'mcp_servers.acs_gateway.env.HARNESS_FILE_SCOPES=' + JSON.stringify(scopes),
    ...(audit ? [
      '-c', 'mcp_servers.acs_gateway.env.HARNESS_AUDIT_DB_PATH=' + JSON.stringify(audit.databasePath),
      '-c', 'mcp_servers.acs_gateway.env.HARNESS_STATE_ROOT=' + JSON.stringify(audit.stateRoot),
      '-c', 'mcp_servers.acs_gateway.env.HARNESS_TASK_ID=' + JSON.stringify(audit.taskId),
      '-c', 'mcp_servers.acs_gateway.env.HARNESS_STAGE_ID=' + JSON.stringify(audit.stageId),
    ] : []),
    '-c', 'mcp_servers.acs_gateway.env.PATH=' + JSON.stringify(shellPath),
    '-c', 'mcp_servers.acs_gateway.env.HOME=' + JSON.stringify(shellHome),
    '-c', 'mcp_servers.acs_gateway.env.TMPDIR=' + JSON.stringify(join(shellHome, 'tmp')),
    '-c', 'mcp_servers.acs_gateway.env.LANG=' + JSON.stringify(process.env.LANG ?? 'C.UTF-8'),
    '-c', 'mcp_servers.acs_gateway.env.NO_COLOR="1"',
    '-c', 'mcp_servers.acs_gateway.enabled_tools=["read_file","write_file","run_check"]',
    '-c', 'mcp_servers.acs_gateway.required=true',
    '-c', 'mcp_servers.acs_gateway.default_tools_approval_mode="auto"',
    '-c', 'mcp_servers.acs_gateway.startup_timeout_sec=30',
    '-c', 'mcp_servers.acs_gateway.tool_timeout_sec=600',
    '-c', 'shell_environment_policy.inherit="none"',
    '-c', 'shell_environment_policy.set.PATH=' + JSON.stringify(shellPath),
    '-c', 'shell_environment_policy.set.HOME=' + JSON.stringify(shellHome),
    '-c', 'shell_environment_policy.set.TMPDIR=' + JSON.stringify(join(shellHome, 'tmp')),
    '-c', 'shell_environment_policy.set.LANG=' + JSON.stringify(process.env.LANG ?? 'C.UTF-8'),
    '-c', 'shell_environment_policy.set.NO_COLOR="1"',
    '--ephemeral',
    '--json',
    '--output-last-message', outputPath,
    '-',
  ];
}

async function assertGitWorktree(path: string): Promise<string> {
  const worktree = await realpath(path);
  const marker = await stat(resolve(worktree, '.git')).catch(() => null);
  if (!marker?.isFile()) throw new Error('Codex must run inside a dedicated git worktree, not the main checkout');
  return worktree;
}

async function assertNoSensitiveFiles(root: string): Promise<void> {
  const blockedNames = new Set([
    '.env', '.env.local', '.env.production', '.netrc', '.npmrc', 'auth.json',
    'credentials.json', 'id_rsa', 'id_ed25519',
  ]);
  const blockedDirectories = new Set(['.aws', '.ssh', '.kube', 'secrets', 'private']);
  const blockedExtensions = new Set(['.pem', '.key', '.p12', '.pfx', '.sqlite', '.sqlite3']);
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const fullPath = resolve(directory, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw new Error('worktree must not contain symlinks');
      if (info.isDirectory()) {
        if (blockedDirectories.has(entry.name.toLowerCase())) {
          throw new Error('worktree contains a sensitive directory');
        }
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage' || entry.name === '.cache') continue;
        await visit(fullPath);
        continue;
      }
      const lower = entry.name.toLowerCase();
      const extension = lower.slice(lower.lastIndexOf('.'));
      if (blockedNames.has(lower) || blockedExtensions.has(extension) ||
          (lower.startsWith('.env.') && lower !== '.env.example' && lower !== '.env.template')) {
        throw new Error('worktree contains a sensitive file');
      }
    }
  };
  await visit(root);
}

async function assertPrivateDirectory(path: string): Promise<string> {
  const directory = await realpath(path);
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error('CODEX_HOME must be a directory');
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new Error('CODEX_HOME must have owner-only permissions (0700); it must not be shared');
  }
  return directory;
}

function isolatedEnvironment(codexHome: string, executable: string): Record<string, string> {
  const keys = ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'LANG', 'LC_ALL', 'TERM', 'NO_COLOR'];
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.HOME = codexHome;
  env.CODEX_HOME = codexHome;
  // Keep the executable's directory available without inheriting API/production credentials.
  if (!env.PATH) env.PATH = dirname(executable);
  return env;
}

function redact(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/((?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
