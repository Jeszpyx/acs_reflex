import { describe, expect, it } from 'bun:test';
import { verifyGitHubAcceptance } from './github-evidence';

const sha = 'a'.repeat(40);
const pr = {
  number: 42,
  html_url: 'https://github.com/Jeszpyx/acs_reflex/pull/42',
  state: 'open',
  draft: true,
  head: { ref: 'feat/test-feature', sha, repo: { full_name: 'Jeszpyx/acs_reflex' } },
};
const run = {
  id: 123,
  name: 'CI',
  path: '.github/workflows/ci.yml',
  head_branch: 'feat/test-feature',
  head_sha: sha,
  run_number: 7,
  run_attempt: 1,
  html_url: 'https://github.com/Jeszpyx/acs_reflex/actions/runs/123',
  status: 'completed',
  conclusion: 'success',
  updated_at: '2026-12-17T12:00:00Z',
};

function mockApi(jobs = [{ name: 'check', status: 'completed', conclusion: 'success' }], overrideRun = {}) {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, authorization: headers.get('Authorization') });
    const body = url.includes('/pulls?')
      ? [pr]
      : url.includes('/actions/runs?')
        ? { workflow_runs: [{ ...run, ...overrideRun }] }
        : { jobs };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetcher, calls };
}

const input = {
  repository: 'Jeszpyx/acs_reflex',
  branch: 'feat/test-feature',
  commitSha: sha,
  token: 'test-read-only-token',
};

describe('GitHub acceptance evidence', () => {
  it('binds acceptance to the exact PR commit and successful CI job', async () => {
    const { fetcher, calls } = mockApi();
    const evidence = await verifyGitHubAcceptance(input, fetcher);
    expect(evidence.commitSha).toBe(sha);
    expect(evidence.pullRequestNumber).toBe(42);
    expect(evidence.workflowRunId).toBe(123);
    expect(evidence.jobs).toEqual([{ name: 'check', conclusion: 'success' }]);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.authorization === 'Bearer test-read-only-token')).toBe(true);
  });

  it('rejects a PR whose head SHA differs from the worktree', async () => {
    const { fetcher } = mockApi();
    const mismatched = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const response = await fetcher(url, init);
      if (String(url).includes('/pulls?')) {
        return new Response(JSON.stringify([{ ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }]), { status: 200 });
      }
      return response;
    };
    await expect(verifyGitHubAcceptance(input, mismatched)).rejects.toThrow('does not match');
  });

  it('rejects failed or incomplete jobs even when the workflow response says success', async () => {
    const { fetcher } = mockApi([{ name: 'check', status: 'completed', conclusion: 'success' }, { name: 'security', status: 'completed', conclusion: 'failure' }]);
    await expect(verifyGitHubAcceptance(input, fetcher)).rejects.toThrow('not completed successfully');
  });

  it('rejects a failed latest CI run', async () => {
    const { fetcher } = mockApi(undefined, { conclusion: 'failure' });
    await expect(verifyGitHubAcceptance(input, fetcher)).rejects.toThrow('not successful');
  });

  it('rejects invalid repo, branch and token input', async () => {
    const { fetcher } = mockApi();
    await expect(verifyGitHubAcceptance({ ...input, repository: '../repo' }, fetcher)).rejects.toThrow();
    await expect(verifyGitHubAcceptance({ ...input, branch: 'main' }, fetcher)).rejects.toThrow();
    await expect(verifyGitHubAcceptance({ ...input, token: '' }, fetcher)).rejects.toThrow();
  });
});
