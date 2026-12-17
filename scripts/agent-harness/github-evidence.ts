export interface GitHubAcceptanceInput {
  readonly repository: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly token: string;
}

export interface GitHubAcceptanceEvidence {
  readonly repository: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly pullRequestDraft: boolean;
  readonly branch: string;
  readonly commitSha: string;
  readonly workflowRunId: number;
  readonly workflowRunUrl: string;
  readonly workflowRunAttempt: number;
  readonly completedAt: string;
  readonly jobs: readonly { readonly name: string; readonly conclusion: string }[];
}

interface PullRequest {
  readonly number: number;
  readonly html_url: string;
  readonly state: string;
  readonly draft: boolean;
  readonly head: { readonly ref: string; readonly sha: string; readonly repo: { readonly full_name: string } | null };
}

interface WorkflowRun {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly run_number: number;
  readonly run_attempt: number;
  readonly html_url: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly updated_at: string;
}

interface WorkflowJob {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Verify a human acceptance against the open PR and the latest CI workflow run
 * for the exact feature-branch commit. The caller must keep the token outside
 * all LLM/provider processes.
 */
export async function verifyGitHubAcceptance(
  input: GitHubAcceptanceInput,
  fetcher: Fetcher = fetch,
): Promise<GitHubAcceptanceEvidence> {
  const [owner, repo] = input.repository.split('/');
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('AGENT_HARNESS_GITHUB_REPO must be owner/repository');
  }
  if (!/^(feat|fix|chore|refactor|docs|test|agent|perf)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(input.branch) ||
      input.branch.includes('..') || input.branch.includes('//')) {
    throw new Error('task branch is not an approved feature branch');
  }
  if (!/^[0-9a-f]{40}$/i.test(input.commitSha)) throw new Error('commit SHA must be a full Git SHA');
  if (!input.token.trim()) throw new Error('a read-only GitHub token is required for acceptance verification');

  const prefix = `/repos/${owner}/${repo}`;
  const head = encodeURIComponent(`${owner}:${input.branch}`);
  const pullRequests = await githubGet<PullRequest[]>(
    `${prefix}/pulls?state=open&head=${head}&per_page=100`, input.token, fetcher,
  );
  const matching = pullRequests.filter((pr) =>
    pr.state === 'open' && pr.head.ref === input.branch && pr.head.repo?.full_name === input.repository,
  );
  if (matching.length !== 1) throw new Error('exactly one open pull request for the task branch is required');
  const pr = matching[0]!;
  if (pr.head.sha !== input.commitSha) throw new Error('pull request head does not match the worktree commit SHA');

  const runsResponse = await githubGet<{ workflow_runs: WorkflowRun[] }>(
    `${prefix}/actions/runs?head_sha=${input.commitSha}&event=pull_request&per_page=100`,
    input.token, fetcher,
  );
  const runs = runsResponse.workflow_runs
    .filter((run) => run.name === 'CI' && run.path === '.github/workflows/ci.yml' &&
      run.head_branch === input.branch && run.head_sha === input.commitSha)
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt);
  const latest = runs[0];
  if (!latest) throw new Error('no GitHub Actions CI run exists for the exact PR commit');
  if (latest.status !== 'completed' || latest.conclusion !== 'success') {
    throw new Error('the latest CI run for the exact PR commit is not successful');
  }

  const jobsResponse = await githubGet<{ jobs: WorkflowJob[] }>(
    `${prefix}/actions/runs/${latest.id}/jobs?per_page=100`, input.token, fetcher,
  );
  const jobs = jobsResponse.jobs ?? [];
  if (!jobs.some((job) => job.name === 'check')) throw new Error('the required CI check job is missing');
  if (jobs.length === 0 || jobs.some((job) => job.status !== 'completed' || job.conclusion !== 'success')) {
    throw new Error('one or more CI jobs are not completed successfully');
  }

  return {
    repository: input.repository,
    pullRequestNumber: pr.number,
    pullRequestUrl: pr.html_url,
    pullRequestDraft: pr.draft,
    branch: input.branch,
    commitSha: input.commitSha,
    workflowRunId: latest.id,
    workflowRunUrl: latest.html_url,
    workflowRunAttempt: latest.run_attempt,
    completedAt: latest.updated_at,
    jobs: jobs.map((job) => ({ name: job.name, conclusion: job.conclusion ?? 'unknown' })),
  };
}

async function githubGet<T>(path: string, token: string, fetcher: Fetcher): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('GitHub acceptance verification request failed');
  }
  if (!response.ok) throw new Error(`GitHub acceptance verification returned HTTP ${response.status}`);
  try {
    return await response.json() as T;
  } catch {
    throw new Error('GitHub acceptance verification returned invalid JSON');
  }
}
