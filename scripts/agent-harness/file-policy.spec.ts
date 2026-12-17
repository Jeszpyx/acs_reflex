import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeFileAccess } from './file-policy';

let root = '';
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = '';
});
async function fixture() {
  root = await mkdtemp(join(tmpdir(), 'acs-agent-policy-'));
  await mkdir(join(root, 'packages/server/src'), { recursive: true });
  await mkdir(join(root, 'packages/server/prisma/migrations'), { recursive: true });
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'packages/server/src/service.ts'), 'export const value = 1;');
  await writeFile(join(root, '.env'), 'DO_NOT_READ=secret');
  return root;
}

describe('Agent Harness file policy', () => {
  it('allows only scoped implementation writes on a feature branch', async () => {
    const repo = await fixture();
    const result = await authorizeFileAccess({
      repositoryRoot: repo,
      candidatePath: 'packages/server/src/new-service.ts',
      operation: 'write',
      role: 'implementation',
      branch: 'feat/agent-runtime',
      scope: { paths: ['packages/server/src'] },
    });
    expect(result.allowed).toBe(true);
  });


  it('allows writes on agent-prefixed branches created by the worktree manager', async () => {
    const repo = await fixture();
    const result = await authorizeFileAccess({
      repositoryRoot: repo,
      candidatePath: 'packages/server/src/new-service.ts',
      operation: 'write',
      role: 'implementation',
      branch: 'agent/task-123',
      scope: { paths: ['packages/server/src'] },
    });
    expect(result.allowed).toBe(true);
  });

  it('denies writes by independent read-only roles and writes to main', async () => {
    const repo = await fixture();
    const reviewer = await authorizeFileAccess({
      repositoryRoot: repo, candidatePath: 'docs/review.md', operation: 'write',
      role: 'reviewer', branch: 'feat/review', scope: { paths: ['docs'] },
    });
    const main = await authorizeFileAccess({
      repositoryRoot: repo, candidatePath: 'packages/server/src/service.ts', operation: 'write',
      role: 'implementation', branch: 'main', scope: { paths: ['packages/server/src'] },
    });
    expect(reviewer).toMatchObject({ allowed: false, reason: 'role is read-only' });
    expect(main).toMatchObject({ allowed: false, reason: 'writes require an approved feature branch prefix' });
  });

  it('denies secrets, migrations, production paths and paths outside the repository', async () => {
    const repo = await fixture();
    const requests = [
      { candidatePath: '.env', operation: 'read' as const },
      { candidatePath: 'packages/server/prisma/migrations/20261217_init/migration.sql', operation: 'write' as const },
      { candidatePath: 'deploy/release/release.sh', operation: 'write' as const },
      { candidatePath: 'scripts/agent-harness/mcp-server.ts', operation: 'write' as const },
      { candidatePath: 'docs/adr/0001-example.md', operation: 'write' as const },
      { candidatePath: 'docs/plan/AGENTS.md', operation: 'write' as const },
      { candidatePath: 'AGENTS.md', operation: 'write' as const },
      { candidatePath: 'docs/engineering/agent-harness/RUNTIME.md', operation: 'write' as const },
      { candidatePath: '.agents/skills/docs-research/SKILL.md', operation: 'write' as const },
      { candidatePath: '../outside.txt', operation: 'read' as const },
    ];
    for (const request of requests) {
      const result = await authorizeFileAccess({
        repositoryRoot: repo, ...request, role: 'implementation',
        branch: 'feat/safe', scope: { paths: ['.'] },
      });
      expect(result.allowed).toBe(false);
    }
  });

  it('denies symlinks that resolve outside the worktree', async () => {
    const repo = await fixture();
    const outside = join(tmpdir(), 'acs-agent-policy-outside.txt');
    await writeFile(outside, 'private');
    try {
      await symlink(outside, join(repo, 'docs', 'linked.txt'));
      const result = await authorizeFileAccess({
        repositoryRoot: repo, candidatePath: 'docs/linked.txt', operation: 'read',
        role: 'explorer', branch: 'feat/safe', scope: { paths: [] },
      });
      expect(result).toMatchObject({ allowed: false, reason: 'resolved symlink escapes repository root' });
    } finally {
      await rm(outside, { force: true });
    }
  });

  it('denies writes from non-feature branch names', async () => {
    const repo = await fixture();
    const result = await authorizeFileAccess({
      repositoryRoot: repo, candidatePath: 'packages/server/src/service.ts', operation: 'write',
      role: 'implementation', branch: 'release/production', scope: { paths: ['packages/server/src'] },
    });
    expect(result).toMatchObject({ allowed: false, reason: 'writes require an approved feature branch prefix' });
  });

  it('allows reviewers to read ordinary source files', async () => {
    const repo = await fixture();
    const result = await authorizeFileAccess({
      repositoryRoot: repo, candidatePath: 'packages/server/src/service.ts', operation: 'read',
      role: 'reviewer', branch: 'feat/review', scope: { paths: [] },
    });
    expect(result.allowed).toBe(true);
  });
});
