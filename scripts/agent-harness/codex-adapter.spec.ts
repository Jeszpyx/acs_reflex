import { describe, expect, it } from 'bun:test';
import { buildCodexArgs } from './codex-adapter';

describe('Codex adapter sandbox policy', () => {
  it('uses read-only shell sandbox for every role', () => {
    const roles = [
      'explorer', 'architect', 'planner', 'test_engineer', 'implementation',
      'integration', 'reviewer', 'qa_verifier', 'acceptance',
    ] as const;
    for (const role of roles) {
      const args = buildCodexArgs('/worktree', '/state/result.md', role);
      expect(args).toContain('read-only');
      expect(args).not.toContain('workspace-write');
      expect(args).toContain('--ignore-user-config');
      expect(args).toContain('--ask-for-approval');
      expect(args).toContain('never');
      expect(args).not.toContain('danger-full-access');
      expect(args).not.toContain('--yolo');
      expect(args).not.toContain('--trust');
    }
  });

  it('requires the ACS MCP gateway and passes only role and scoped paths', () => {
    const args = buildCodexArgs('/worktree', '/state/result.md', 'implementation');
    expect(args).toContain('mcp_servers.acs_gateway.enabled_tools=["read_file","write_file","run_check"]');
    expect(args).toContain('mcp_servers.acs_gateway.required=true');
    expect(args).toContain('shell_environment_policy.inherit="none"');
    expect(args).toContain('shell_environment_policy.set.HOME="/tmp/acs-agent-shell-home"');
    expect(args.some((arg) => arg.includes('CODEX_HOME'))).toBe(false);
    expect(args).toContain('mcp_servers.acs_gateway.default_tools_approval_mode="auto"');
    expect(args).toContain('mcp_servers.acs_gateway.env.HARNESS_ROLE="implementation"');
    expect(args).toContain('mcp_servers.acs_gateway.env.HOME="/tmp/acs-agent-shell-home"');
    expect(args).toContain('mcp_servers.acs_gateway.env.TMPDIR="/tmp/acs-agent-shell-home/tmp"');
    expect(args.some((arg) => arg.includes('mcp_servers.acs_gateway.args=["scripts/agent-harness/mcp-server.ts"]'))).toBe(true);
    expect(args.some((arg) => arg.includes('packages/server/src'))).toBe(true);
  });

  it('passes task-scoped audit context to the required MCP gateway without shell inheritance', () => {
    const args = buildCodexArgs('/worktree', '/state/result.md', 'implementation', '/state/shell', '/usr/bin:/bin', {
      databasePath: '/state/state.sqlite',
      stateRoot: '/state',
      taskId: 'task-123',
      stageId: 'stage-456',
    });
    expect(args).toContain('mcp_servers.acs_gateway.env.HARNESS_AUDIT_DB_PATH="/state/state.sqlite"');
    expect(args).toContain('mcp_servers.acs_gateway.env.HARNESS_STATE_ROOT="/state"');
    expect(args).toContain('mcp_servers.acs_gateway.env.HARNESS_TASK_ID="task-123"');
    expect(args).toContain('mcp_servers.acs_gateway.env.HARNESS_STAGE_ID="stage-456"');
    expect(args).toContain('shell_environment_policy.inherit="none"');
  });

  it('uses ephemeral JSON mode and an explicit output artifact', () => {
    const args = buildCodexArgs('/tmp/worktree', '/tmp/state/result.md', 'reviewer');
    expect(args.slice(0, 7)).toEqual([
      'exec',
      '--cd', '/tmp/worktree',
      '--sandbox', 'read-only',
      '--ask-for-approval', 'never',
    ]);
    expect(args).toContain('--ephemeral');
    expect(args).toContain('--json');
    expect(args).toContain('--output-last-message');
    expect(args).toContain('/tmp/state/result.md');
  });
});
