import { describe, expect, it } from 'bun:test';
import { parseHostIsolationConfig } from './host-isolation';

const valid = {
  version: 1 as const,
  workerUid: 1201,
  workerGid: 1201,
  worktreeRoot: '/var/lib/acs-agent/worktrees',
  codexHomeRoot: '/var/lib/acs-agent/codex',
  stateRoot: '/var/lib/acs-agent/state',
  gitCommonDir: '/srv/acs_reflex/.git',
};

describe('Harness host isolation config', () => {
  it('accepts a complete versioned root-policy document', () => {
    expect(parseHostIsolationConfig(JSON.stringify(valid))).toEqual(valid);
  });

  it('rejects missing and unknown properties', () => {
    const { gitCommonDir: _removed, ...missing } = valid;
    expect(() => parseHostIsolationConfig(JSON.stringify(missing))).toThrow();
    expect(() => parseHostIsolationConfig(JSON.stringify({ ...valid, allowNetwork: true }))).toThrow();
  });

  it('rejects invalid identity and relative paths', () => {
    expect(() => parseHostIsolationConfig(JSON.stringify({ ...valid, workerUid: 0 }))).toThrow();
    expect(() => parseHostIsolationConfig(JSON.stringify({ ...valid, worktreeRoot: '../worktrees' }))).toThrow();
    expect(() => parseHostIsolationConfig(JSON.stringify({ ...valid, worktreeRoot: '/var/lib/acs-agent/\\nworktrees' }))).toThrow();
  });

  it('rejects malformed JSON and non-object input', () => {
    expect(() => parseHostIsolationConfig('{')).toThrow();
    expect(() => parseHostIsolationConfig('[]')).toThrow();
  });
});
