import { chmod, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface WorktreeResult {
  readonly path: string;
  readonly branch: string;
  readonly baseSha: string;
}

export class GitWorktreeManager {
  async create(repositoryRoot: string, taskId: string, branch: string, baseSha: string): Promise<WorktreeResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(taskId)) throw new Error('taskId must be a safe identifier');
    if (!/^(feat|fix|chore|refactor|docs|test|agent|perf)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) ||
        branch.includes('..') || branch.includes('//')) {
      throw new Error('worktree branch must be a namespaced feature branch');
    }
    if (!/^[0-9a-f]{40}$/i.test(baseSha)) throw new Error('baseSha must be a full commit SHA');

    const root = await realpath(repositoryRoot);
    const parent = resolve(dirname(root), '.acs-reflex-agent-worktrees');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(parent, 0o700);
    const canonicalParent = await realpath(parent);
    const parentInfo = await stat(canonicalParent);
    const getEffectiveUid = process.geteuid;
    if (typeof getEffectiveUid !== 'function' || !parentInfo.isDirectory() || parentInfo.uid !== getEffectiveUid() || (parentInfo.mode & 0o077) !== 0) {
      throw new Error('worktree parent must be worker-owned and have mode 0700');
    }
    if (isWithin(root, canonicalParent) || isWithin(canonicalParent, root)) {
      throw new Error('worktree parent must be separate from the main repository');
    }
    const worktreePath = resolve(canonicalParent, `${basename(root)}-${taskId}`);
    if (!isAbsolute(worktreePath)) throw new Error('worktree path must be absolute');
    if (await stat(worktreePath).then(() => true).catch(() => false)) {
      throw new Error('worktree path already exists');
    }

    await this.git(root, ['rev-parse', '--is-inside-work-tree']);
    await this.git(root, ['cat-file', '-e', `${baseSha}^{commit}`]);
    await this.git(root, ['worktree', 'add', '-b', branch, worktreePath, baseSha]);

    const marker = await stat(resolve(worktreePath, '.git')).catch(() => null);
    if (!marker?.isFile()) {
      await this.git(root, ['worktree', 'remove', worktreePath]).catch(() => undefined);
      throw new Error('Git did not create a linked worktree');
    }
    const actualSha = await this.git(worktreePath, ['rev-parse', 'HEAD']);
    if (actualSha !== baseSha) {
      await this.git(root, ['worktree', 'remove', worktreePath]).catch(() => undefined);
      throw new Error('worktree HEAD does not match requested base SHA');
    }
    return { path: worktreePath, branch, baseSha };
  }

  async status(worktreePath: string): Promise<string> {
    const path = await realpath(worktreePath);
    await this.assertWorktree(path);
    return this.git(path, ['status', '--porcelain=v1', '--untracked-files=all']);
  }

  async diffCheck(worktreePath: string): Promise<{ readonly exitCode: number; readonly summary: string }> {
    const path = await realpath(worktreePath);
    await this.assertWorktree(path);
    const result = await this.gitResult(path, ['diff', '--check']);
    return { exitCode: result.exitCode, summary: result.exitCode === 0 ? 'diff check passed' : 'diff check failed' };
  }

  private async assertWorktree(path: string): Promise<void> {
    const marker = await stat(resolve(path, '.git')).catch(() => null);
    if (!marker?.isFile()) throw new Error('operation requires a linked Git worktree');
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const result = await this.gitResult(cwd, args);
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed with exit code ${result.exitCode}`);
    return result.stdout.trim();
  }

  private async gitResult(cwd: string, args: string[]): Promise<{ exitCode: number; stdout: string }> {
    const executable = Bun.which('git');
    if (!executable) throw new Error('git is not installed or not available on PATH');
    const env: Record<string, string> = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR']) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    const hooksPath = resolve(dirname(cwd), '.acs-agent-empty-hooks');
    await mkdir(hooksPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(hooksPath, 0o700);
    env.GIT_CONFIG_NOSYSTEM = '1';
    const child = Bun.spawn([executable, '-C', cwd, '-c', `core.hooksPath=${hooksPath}`, ...args], {
      cwd,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 60_000);
    let stdout = '';
    try { stdout = await new Response(child.stdout).text(); } finally { clearTimeout(timeout); }
    const exitCode = await child.exited;
    if (timedOut) return { exitCode: 124, stdout: '' };
    return { exitCode, stdout };
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
