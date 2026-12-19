import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeFileAccess } from './file-policy';
import { decideCursorHook, loadLease, type ActiveLease } from './cursor-policy';

const lease: ActiveLease = {
  version: 1,
  taskId: 'task-1',
  role: 'implementation',
  branch: 'feat/sum-helper',
  scope: ['packages/shared/src/sum.ts'],
  expiresAt: '2099-01-01T00:00:00.000Z',
};

describe('Cursor hook policy', () => {
  it('denies merge, force-push, secret reads and writes outside the lease', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acs-cursor-policy-'));
    await mkdir(join(root, 'packages/shared/src'), { recursive: true });
    await writeFile(join(root, 'packages/shared/src/sum.ts'), 'export {}\n');
    expect(decideCursorHook({ command: 'git merge main', cwd: root, sandbox: false }, null, root).permission).toBe('deny');
    expect(decideCursorHook({ command: 'git push origin main', cwd: root, sandbox: false }, null, root).permission).toBe('deny');
    expect(decideCursorHook({ command: 'git push --force origin feat/sum-helper', cwd: root, sandbox: false }, null, root).permission).toBe('deny');
    expect(decideCursorHook({ command: 'git status', cwd: root, sandbox: false }, null, root).permission).toBe('allow');
    expect(decideCursorHook({
      tool_name: 'Write',
      tool_input: { path: 'packages/shared/src/other.ts' },
      cwd: root,
    }, lease, root).permission).toBe('deny');
    expect(decideCursorHook({
      tool_name: 'Write',
      tool_input: { path: 'packages/shared/src/sum.ts' },
      cwd: root,
    }, lease, root).permission).toBe('allow');
    expect(decideCursorHook({ file_path: join(root, '.env'), content: 'PIN=1' }, null, root).permission).toBe('deny');

    const reviewer = await authorizeFileAccess({
      repositoryRoot: root,
      candidatePath: 'packages/shared/src/sum.ts',
      operation: 'write',
      role: 'security_reviewer',
      branch: 'feat/sum-helper',
      scope: { paths: ['packages/shared/src/sum.ts'] },
    });
    expect(reviewer.allowed).toBe(false);
    if (!reviewer.allowed) expect(reviewer.reason).toBe('role is read-only');
  });

  it('runs the hook process and denies git merge', async () => {
    const child = Bun.spawn([process.execPath, 'scripts/agent-harness/cursor-hook.ts'], {
      cwd: process.cwd(),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    child.stdin.write(JSON.stringify({ command: 'git merge main', cwd: process.cwd(), sandbox: false }));
    child.stdin.end();
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout).permission).toBe('deny');
  });

  it('fails closed while a harness session is active and the lease cannot be verified', () => {
    const expired = JSON.stringify({ ...lease, expiresAt: '2000-01-01T00:00:00.000Z' });
    expect(loadLease(expired)).toBe('expired');
    expect(decideCursorHook({ command: 'git status', cwd: 'D:/repo', sandbox: false }, null, 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({ command: 'git status', cwd: 'D:/repo', sandbox: false }, 'expired', 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({ command: 'git status', cwd: 'D:/repo', sandbox: false }, 'invalid', 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({
      tool_name: 'Write',
      tool_input: { path: 'packages/shared/src/sum.ts' },
      cwd: 'D:/repo',
    }, null, 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({
      tool_name: 'Write',
      tool_input: { path: 'packages/shared/src/sum.ts' },
      cwd: 'D:/repo',
    }, { ...lease, role: 'reviewer' }, 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({
      tool_name: 'Write',
      tool_input: { path: '.cursor/hooks.json' },
      cwd: 'D:/repo',
    }, lease, 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({ file_path: 'D:/repo/.env', content: 'PIN=1' }, null, 'D:/repo', 'active').permission).toBe('deny');
    expect(decideCursorHook({ command: 'git status', cwd: 'D:/repo', sandbox: false }, null, 'D:/repo', 'inactive').permission).toBe('allow');
  });
});
