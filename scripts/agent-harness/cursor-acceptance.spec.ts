import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CursorStageRequest, CursorStageResult } from './cursor-adapter';
import { runCursorTask } from './cursor-workflow';
import { TaskStore } from './task-store';
import { verifyQaWorktree } from './worktree-evidence';

let base = '';
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true });
  base = '';
});

async function git(cwd: string, args: string[]): Promise<string> {
  const executable = Bun.which('git');
  if (!executable) throw new Error('git is required');
  const child = Bun.spawn([executable, '-C', cwd, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  if (code !== 0) throw new Error(stderr || stdout || `git exited ${code}`);
  return stdout.trim();
}

function stageResult(message: string, actualModel: string | null): CursorStageResult {
  return {
    exitCode: 0,
    timedOut: false,
    finalMessage: message,
    leaseLost: false,
    actualModel,
    actualModelSource: actualModel ? 'cursor_cli' : null,
  };
}

describe('cursor-v1 acceptance', () => {
  it('runs grill, spec approval, real RED then GREEN, and resumes after a dead worker', async () => {
    base = await mkdtemp(join(tmpdir(), 'acs-cursor-acceptance-'));
    const repo = join(base, 'repo');
    const state = join(base, 'state');
    await mkdir(join(repo, 'packages/shared/src'), { recursive: true });
    await mkdir(state, { recursive: true });
    await writeFile(join(repo, 'packages/shared/src/sum.ts'), 'export function sum(a: number, b: number): number {\n  return 0;\n}\n');
    await git(repo, ['init', '-b', 'main']);
    await git(repo, ['config', 'user.name', 'Harness Test']);
    await git(repo, ['config', 'user.email', 'harness-test@example.invalid']);
    await git(repo, ['add', 'packages/shared/src/sum.ts']);
    await git(repo, ['commit', '-m', 'stub sum']);
    await git(repo, ['checkout', '-b', 'feat/sum-helper']);

    const db = new Database(':memory:');
    const store = new TaskStore(db);
    const spec = await readFile(join(import.meta.dir, '../../docs/engineering/agent-harness/examples/sum-feature-spec.md'), 'utf8');
    const testSource = [
      "import { expect, test } from 'bun:test';",
      "import { sum } from './sum';",
      '',
      "test('adds positive numbers', () => {",
      '  expect(sum(1, 2)).toBe(3);',
      '});',
      '',
    ].join('\n');
    const messages: Record<string, string> = {
      domain_modeling: 'RESULT: COMPLETE\nDOMAIN_BEGIN\nEntity: Sum\nInvariant: sum(a, b) = a + b\nDOMAIN_END\n',
      specification: `RESULT: COMPLETE\nSPEC_BEGIN\n${spec.trim()}\nSPEC_END\n`,
      planning: [
        'RESULT: COMPLETE',
        'FILE_SCOPE_BEGIN',
        'packages/shared/src/sum.ts',
        'packages/shared/src/sum.spec.ts',
        'FILE_SCOPE_END',
        'TEST_COMMAND_BEGIN',
        'bun test packages/shared/src/sum.spec.ts',
        'TEST_COMMAND_END',
      ].join('\n'),
      test_design: `RESULT: COMPLETE\nFILE_WRITE_BEGIN packages/shared/src/sum.spec.ts\n${testSource}FILE_WRITE_END\n`,
      implementation: 'RESULT: COMPLETE\nFILE_WRITE_BEGIN packages/shared/src/sum.ts\nexport function sum(a: number, b: number): number {\n  return a + b;\n}\nFILE_WRITE_END\n',
      refactor: 'RESULT: COMPLETE\nNO_FILE_CHANGES\n',
      integration: 'RESULT: COMPLETE\nIntegration checked against the green test.\n',
      review: 'RESULT: COMPLETE\nNo blocking defects.\n',
      security_review: 'RESULT: COMPLETE\nNo secrets, device commands, or production actions.\n',
      qa: 'RESULT: COMPLETE\nAcceptance criteria match the recorded test exit codes.\n',
    };
    const calls: CursorStageRequest[] = [];
    let grillCount = 0;
    const runStage = async (input: CursorStageRequest): Promise<CursorStageResult> => {
      calls.push(input);
      expect(input.requestedModel).toBe('auto');
      if (input.stage === 'discovery') return stageResult('RESULT: COMPLETE\nsum returns 0.', 'grok-4.7-medium');
      if (input.stage === 'grill') {
        grillCount += 1;
        if (grillCount === 1) return stageResult('RESULT: NEEDS_INPUT\nQUESTION: Should non-finite numbers throw?', null);
        expect(input.prompt).toContain('Only finite numbers');
        return stageResult('RESULT: COMPLETE\nGRILL: CLOSED', null);
      }
      const message = messages[input.stage];
      if (!message) throw new Error(`no scripted message for ${input.stage}`);
      return stageResult(message, null);
    };

    try {
      const task = store.create({ request: 'Add a pure sum helper', branch: 'feat/sum-helper', workflow: 'cursor-v1' });
      store.attachWorktree(task.id, repo);
      store.claimNext(task.id, 'dead-worker', 1_000, new Date(Date.now() - 10_000));
      const options = {
        store,
        taskId: task.id,
        workerId: 'orchestrator',
        stateDirectory: state,
        runStage,
      };

      let current = await runCursorTask(options);
      expect(current.status).toBe('blocked');
      expect(current.currentStage).toBe('grill');
      expect(store.events(task.id).some((event) => event.type === 'task.leaseExpired')).toBe(true);
      expect(store.events(task.id).some((event) => event.type === 'task.created')).toBe(true);

      const answer = 'Only finite numbers.';
      const relativePath = `tasks/${task.id}/grill-answer.md`;
      await mkdir(join(state, 'tasks', task.id), { recursive: true });
      await writeFile(join(state, relativePath), answer);
      const grill = store.stages(task.id).find((stage) => stage.key === 'grill')!;
      store.recordArtifact(task.id, grill.id, 'grill_answer', relativePath, createHash('sha256').update(answer).digest('hex'), 'operator');
      // Длинная история не должна вытеснять первый ответ до составления спецификации.
      for (let i = 0; i < 10; i++) {
        const path = `tasks/${task.id}/note-${i}.md`;
        await writeFile(join(state, path), 'note');
        store.recordArtifact(task.id, grill.id, 'note', path, createHash('sha256').update('note').digest('hex'), 'operator');
      }
      store.resumeAfterInput(task.id, 'operator');

      current = await runCursorTask(options);
      expect(current.status).toBe('blocked');
      expect(current.currentStage).toBe('spec_approval');
      expect(calls.find((call) => call.stage === 'specification')?.prompt).toContain(answer);
      const specification = store.artifacts(task.id).filter((artifact) => artifact.kind === 'specification').at(-1)!;
      store.completeHumanGate(task.id, 'spec_approval', 'operator', 'APPROVE-SPEC', specification.sha256);

      current = await runCursorTask(options);
      expect(current.status).toBe('blocked');
      expect(current.currentStage).toBe('acceptance');
      for (const call of calls.filter((entry) => ['review', 'security_review', 'qa'].includes(entry.stage))) {
        expect(call.prompt).toContain('SPEC_BEGIN');
        expect(call.prompt).toContain('FILE_SCOPE_BEGIN');
        expect(call.prompt).toContain('red_ok exit=1 bun test packages/shared/src/sum.spec.ts');
        expect(call.prompt).toContain('green_ok exit=0 bun test packages/shared/src/sum.spec.ts');
      }
      expect(store.fileOwners(task.id)).toEqual([
        { path: 'packages/shared/src/sum.spec.ts', ownerRole: 'test_engineer' },
        { path: 'packages/shared/src/sum.ts', ownerRole: 'implementation' },
      ]);
      expect(calls.find((call) => call.stage === 'test_design')?.fileScopes).toEqual(['packages/shared/src/sum.spec.ts']);
      expect(calls.find((call) => call.stage === 'implementation')?.fileScopes).toEqual(['packages/shared/src/sum.ts']);
      expect(calls.map((call) => call.role)).toEqual([
        'explorer', 'explorer', 'explorer', 'domain_modeler', 'specifier', 'architect', 'test_engineer',
        'implementation', 'implementation', 'integration', 'reviewer', 'security_reviewer', 'qa_verifier',
      ]);
      expect(calls.filter((call) => call.role === 'security_reviewer' || call.role === 'reviewer').every((call) => call.fileScopes.length === 0)).toBe(true);
      expect(await readFile(join(repo, 'packages/shared/src/sum.ts'), 'utf8')).toContain('return a + b;');
      const checks = store.checks(task.id);
      const red = checks.find((check) => check.classification === 'red_ok');
      const green = checks.find((check) => check.classification === 'green_ok');
      expect(red?.command).toBe('bun test packages/shared/src/sum.spec.ts');
      expect(red?.exitCode).toBeGreaterThan(0);
      expect(green?.command).toBe('bun test packages/shared/src/sum.spec.ts');
      expect(green?.exitCode).toBe(0);
      const discoveryRun = store.modelRuns(task.id).find((run) => run.actualModel === 'grok-4.7-medium');
      expect(discoveryRun?.actualSource).toBe('cursor_cli');
      expect(store.modelRuns(task.id).some((run) => run.requestedModel === 'auto' && run.actualModel === null)).toBe(true);
      expect(store.modelRuns(task.id).some((run) => run.requestedModel === 'xai/grok-4.7')).toBe(false);

      const qa = store.artifacts(task.id).filter((artifact) => artifact.kind === 'qa').at(-1)!;
      const qaWorktree = store.artifacts(task.id).filter((artifact) => artifact.kind === 'qa_worktree').at(-1)!;
      const evidence = await readFile(join(state, qaWorktree.relativePath), 'utf8');
      await verifyQaWorktree(repo, task.branch, qa.sha256, evidence);
      await expect(verifyQaWorktree(repo, task.branch, '0'.repeat(64), evidence)).rejects.toThrow(/does not match/);
      const implementation = join(repo, 'packages/shared/src/sum.ts');
      const reviewed = await readFile(implementation, 'utf8');
      await writeFile(implementation, reviewed + '\n// Changed after QA.\n');
      await expect(verifyQaWorktree(repo, task.branch, qa.sha256, evidence)).rejects.toThrow(/changed/);
      await writeFile(implementation, reviewed);
      const testPath = join(repo, 'packages/shared/src/sum.spec.ts');
      const reviewedTest = await readFile(testPath, 'utf8');
      await writeFile(testPath, reviewedTest + '\n// Untracked test changed after QA.\n');
      await expect(verifyQaWorktree(repo, task.branch, qa.sha256, evidence)).rejects.toThrow(/changed/);
      await writeFile(testPath, reviewedTest);
      await verifyQaWorktree(repo, task.branch, qa.sha256, evidence);
      store.completeHumanGate(task.id, 'acceptance', 'operator', 'ACCEPT-RESULT', qa.sha256);
      expect(store.get(task.id)?.status).toBe('accepted');
      const event = store.events(task.id)[0]!;
      expect(() => db.query('DELETE FROM harness_events WHERE id = ?').run(event.id)).toThrow(/append-only/);
      expect(store.events(task.id).some((item) => item.type === 'task.accepted')).toBe(true);
      expect(store.events(task.id).some((item) => item.type === 'task.leaseExpired')).toBe(true);
    } finally {
      db.close();
    }
  });
});
