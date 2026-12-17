import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexStage } from './codex-adapter';
import { FeatureOrchestrator, parseStageResult } from './orchestrator';
import { TaskStore } from './task-store';

let temporaryDirectory = '';
afterEach(async () => {
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = '';
});

describe('FeatureOrchestrator stage result protocol', () => {
  it('accepts only explicit COMPLETE marker on the first line', () => {
    expect(parseStageResult('RESULT: COMPLETE\nSummary: implemented')).toEqual({ status: 'COMPLETE' });
    expect(parseStageResult('Implementation complete\nRESULT: COMPLETE')).toBeNull();
  });

  it('parses BLOCKED and a valid restart stage', () => {
    expect(parseStageResult('RESULT: BLOCKED\nERROR_CODE: REVIEW_BLOCKED\nRESTART_FROM: implementation'))
      .toEqual({ status: 'BLOCKED', restartFrom: 'implementation' });
  });

  it('ignores invalid restart stage and distinguishes human input', () => {
    expect(parseStageResult('RESULT: BLOCKED\nRESTART_FROM: main')).toEqual({ status: 'BLOCKED' });
    expect(parseStageResult('RESULT: NEEDS_INPUT\nQuestion: clarify policy')).toEqual({ status: 'NEEDS_INPUT' });
    expect(parseStageResult('')).toBeNull();
  });

  it('runs every automatic stage in order and stops before human acceptance', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'acs-agent-orchestrator-'));
    const db = new Database(':memory:');
    const store = new TaskStore(db);
    const task = store.create({ request: 'Implement feature: test orchestrator lifecycle', branch: 'feat/test-orchestrator' });
    store.attachWorktree(task.id, join(temporaryDirectory, 'worktree'));
    const previousIsolation = process.env.AGENT_HARNESS_ISOLATED_OS_USER;
    process.env.AGENT_HARNESS_ISOLATED_OS_USER = '1';
    const roles: string[] = [];
    const fakeRunner: typeof runCodexStage = async ({ role }) => {
      roles.push(role);
      return { exitCode: 0, timedOut: false, durationMs: 1, finalMessage: 'RESULT: COMPLETE\nStage completed', leaseLost: false };
    };

    try {
      const orchestrator = new FeatureOrchestrator({
        store,
        codexHome: join(temporaryDirectory, 'codex-home'),
        stateDirectory: join(temporaryDirectory, 'state'),
        workerId: 'test-worker',
        auditDatabasePath: join(temporaryDirectory, 'state.sqlite'),
        verifyHostIsolation: async () => undefined,
        runStage: fakeRunner,
      });
      const result = await orchestrator.run(task.id);
      expect(roles).toEqual([
        'explorer', 'architect', 'planner', 'test_engineer',
        'implementation', 'integration', 'reviewer', 'qa_verifier',
      ]);
      expect(result.status).toBe('queued');
      expect(store.stages(task.id).at(-1)?.status).toBe('pending');
    } finally {
      if (previousIsolation === undefined) delete process.env.AGENT_HARNESS_ISOLATED_OS_USER;
      else process.env.AGENT_HARNESS_ISOLATED_OS_USER = previousIsolation;
      db.close();
    }
  });
});
