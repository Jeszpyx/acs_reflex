import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const CONFIG_PATH = '/etc/acs-agent-harness/isolation.json';
const MAX_CONFIG_BYTES = 16 * 1024;

export interface HostIsolationConfig {
  readonly version: 1;
  readonly workerUid: number;
  readonly workerGid: number;
  readonly worktreeRoot: string;
  readonly codexHomeRoot: string;
  readonly stateRoot: string;
  readonly gitCommonDir: string;
}

export interface HostIsolationTargets {
  readonly worktreePath: string;
  readonly codexHome: string;
  readonly stateDirectory: string;
}

/**
 * A root-owned host policy replaces the old self-asserted environment flag.
 * This is a guardrail, not a substitute for a dedicated VM/container boundary.
 */
export async function assertHostIsolation(targets: HostIsolationTargets): Promise<void> {
  if (process.platform !== 'linux' || typeof process.geteuid !== 'function' || typeof process.getegid !== 'function') {
    throw new Error('autonomous Harness execution requires Linux with effective UID/GID support');
  }

  const configInfo = await lstat(CONFIG_PATH).catch(() => null);
  if (!configInfo?.isFile() || configInfo.isSymbolicLink() || configInfo.uid !== 0 || (configInfo.mode & 0o022) !== 0) {
    throw new Error('missing or unsafe root-owned Harness isolation config');
  }
  const directoryInfo = await lstat(dirname(CONFIG_PATH)).catch(() => null);
  if (!directoryInfo?.isDirectory() || directoryInfo.isSymbolicLink() || directoryInfo.uid !== 0 || (directoryInfo.mode & 0o022) !== 0) {
    throw new Error('Harness isolation config directory must be root-owned and not group/world writable');
  }
  if (configInfo.size > MAX_CONFIG_BYTES) throw new Error('Harness isolation config exceeds size limit');

  const config = parseHostIsolationConfig(await readFile(CONFIG_PATH, 'utf8'));
  if (process.geteuid() === 0 || process.geteuid() !== config.workerUid || process.getegid() !== config.workerGid) {
    throw new Error('Harness process does not run under the configured unprivileged worker UID/GID');
  }

  const [worktree, codexHome, stateDirectory, worktreeRoot, codexHomeRoot, stateRoot, gitCommonDir] = await Promise.all([
    realpath(targets.worktreePath),
    realpath(targets.codexHome),
    realpath(targets.stateDirectory),
    realpath(config.worktreeRoot),
    realpath(config.codexHomeRoot),
    realpath(config.stateRoot),
    getGitCommonDir(targets.worktreePath),
  ]);

  assertWithin(worktreeRoot, worktree, 'worktree is outside the root-approved worktree directory');
  assertWithin(codexHomeRoot, codexHome, 'CODEX_HOME is outside the root-approved Codex directory');
  assertWithin(stateRoot, stateDirectory, 'Harness state is outside the root-approved state directory');
  if (gitCommonDir !== await realpath(config.gitCommonDir)) {
    throw new Error('worktree belongs to an unapproved Git repository');
  }

  for (const directory of [worktreeRoot, codexHomeRoot, stateRoot]) {
    const info = await stat(directory);
    if (!info.isDirectory() || info.uid !== config.workerUid || (info.mode & 0o077) !== 0) {
      throw new Error('agent data directories must be worker-owned and have mode 0700');
    }
  }
}

export function parseHostIsolationConfig(raw: string): HostIsolationConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Harness isolation config must be valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Harness isolation config must be a JSON object');
  }
  const item = value as Record<string, unknown>;
  const allowed = new Set(['version', 'workerUid', 'workerGid', 'worktreeRoot', 'codexHomeRoot', 'stateRoot', 'gitCommonDir']);
  if (Object.keys(item).some((key) => !allowed.has(key)) || Object.keys(item).length !== allowed.size) {
    throw new Error('Harness isolation config has missing or unknown fields');
  }
  if (item.version !== 1 || !Number.isInteger(item.workerUid) || (item.workerUid as number) <= 0 ||
      !Number.isInteger(item.workerGid) || (item.workerGid as number) <= 0) {
    throw new Error('Harness isolation config version and worker UID/GID are invalid');
  }
  for (const key of ['worktreeRoot', 'codexHomeRoot', 'stateRoot', 'gitCommonDir'] as const) {
    const path = item[key];
    if (typeof path !== 'string' || !isAbsolute(path) || /[\\u0000-\\u001f]/.test(path) || resolve(path) !== path) {
      throw new Error(`Harness isolation config ${key} must be a canonical absolute path`);
    }
  }
  return item as unknown as HostIsolationConfig;
}

async function getGitCommonDir(worktreePath: string): Promise<string> {
  const result = Bun.spawnSync(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreePath,
    stdout: 'pipe',
    stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent' },
  });
  if (!result.success) throw new Error('cannot verify the worktree Git common directory');
  return realpath(result.stdout.toString().trim());
}

function assertWithin(root: string, candidate: string, message: string): void {
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(message);
}
