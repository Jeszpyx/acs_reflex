import { SPEC_HEADINGS, specificationIsComplete } from './stage-protocol';
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { classifyTestRun } from './tdd-runner';
import { TaskStore } from './task-store';

describe('cursor-v1 workflow contract', () => {
  it('requires at least one passing test for GREEN', () => {
    expect(classifyTestRun('green', 0, ' 0 pass\n 1 skip')).toBe('green_failed');
    expect(classifyTestRun('green', 0, ' 10 pass\n 0 fail')).toBe('green_ok');
  });

  it('rejects empty spec sections', () => {
    const body = ['SPEC_BEGIN', ...SPEC_HEADINGS, 'SPEC_END'].join('\n');
    expect(specificationIsComplete(body)).toBe(false);
  });

  it('creates the human-gated stage graph and refuses a second active task', () => {
    const db = new Database(':memory:');
    const store = new TaskStore(db);
    try {
      const task = store.create({
        request: 'Add a pure sum helper',
        branch: 'feat/sum-helper',
        workflow: 'cursor-v1',
      });
      expect(task.workflow).toBe('cursor-v1');
      expect(store.stages(task.id).map((stage) => stage.key)).toEqual([
        'discovery',
        'grill',
        'domain_modeling',
        'specification',
        'spec_approval',
        'planning',
        'test_design',
        'red_verification',
        'implementation',
        'green_verification',
        'refactor',
        'integration',
        'review',
        'security_review',
        'qa',
        'acceptance',
      ]);
      expect(store.stages(task.id).find((stage) => stage.key === 'spec_approval')?.role).toBe('human');
      expect(store.stages(task.id).find((stage) => stage.key === 'acceptance')?.role).toBe('human');
      expect(() => store.create({
        request: 'Another feature',
        branch: 'feat/other',
        workflow: 'cursor-v1',
      })).toThrow(/one active task/);
    } finally {
      db.close();
    }
  });
});
