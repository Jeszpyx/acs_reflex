import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { TaskStore } from './task-store';
import { GitWorktreeManager } from './worktree-manager';
import { FeatureOrchestrator } from './orchestrator';
import { verifyGitHubAcceptance } from './github-evidence';
import { verifyQaWorktree } from './worktree-evidence';
const databasePath = resolve(process.env.AGENT_HARNESS_DB ?? '.agent-harness/state.sqlite');
const stateDirectoryPath = resolve(process.env.AGENT_HARNESS_STATE_DIR ?? dirname(databasePath));
if (dirname(databasePath) !== stateDirectoryPath) {
  throw new Error('AGENT_HARNESS_DB must be directly inside AGENT_HARNESS_STATE_DIR');
}
await mkdir(stateDirectoryPath, { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') await chmod(stateDirectoryPath, 0o700);
const db = new Database(databasePath, { create: true, strict: true });
if (process.platform !== 'win32') await chmod(databasePath, 0o600);
const store = new TaskStore(db);

try {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'create': {
      const request = args[0];
      const branch = args[1];
      if (!request || !branch) usage();
      const task = store.create({ request, branch });
      console.log(JSON.stringify(task, null, 2));
      break;
    }
    case 'show': {
      const id = args[0];
      if (!id) usage();
      const task = store.get(id);
      if (!task) throw new Error('task not found');
      console.log(JSON.stringify({
        task,
        stages: store.stages(id),
        events: store.events(id),
        artifacts: store.artifacts(id),
        approvals: store.approvals(id),
        modelRuns: store.modelRuns(id),
        checks: store.checks(id),
        fileOwners: store.fileOwners(id),
      }, null, 2));
      break;
    }
    case 'feature': {
      const request = args[0];
      const branch = args[1];
      if (!request || !branch) usage();
      const task = store.create({ request, branch, workflow: 'cursor-v1' });
      console.log(JSON.stringify(task, null, 2));
      break;
    }
    case 'prepare': {
      const [id, repositoryRoot, baseSha] = args;
      if (!id || !repositoryRoot || !baseSha) usage();
      const task = store.get(id);
      if (!task) throw new Error('task not found');
      if (task.worktreePath) throw new Error('task already has a worktree');
      const manager = new GitWorktreeManager();
      const worktree = await manager.create(repositoryRoot, id, task.branch, baseSha);
      store.attachWorktree(id, worktree.path);
      console.log(JSON.stringify(worktree, null, 2));
      break;
    }
    case 'run': {
      const id = args[0];
      if (!id) usage();
      const existing = store.get(id);
      if (!existing) throw new Error('task not found');
      const codexHome = existing.workflow === 'cursor-v1'
        ? (process.env.CODEX_HOME ?? stateDirectoryPath)
        : process.env.CODEX_HOME;
      if (!codexHome) usage();
      const orchestrator = new FeatureOrchestrator({
        store,
        codexHome,
        stateDirectory: stateDirectoryPath,
        auditDatabasePath: databasePath,
        workerId: process.env.AGENT_HARNESS_WORKER_ID ?? 'worker-1',
      });
      const task = await orchestrator.run(id);
      console.log(JSON.stringify(task, null, 2));
      break;
    }
    case 'claim': {
      const [id, worker] = args;
      if (!id || !worker) usage();
      const claimed = store.claimNext(id, worker);
      console.log(JSON.stringify(claimed, null, 2));
      break;
    }
    case 'heartbeat': {
      const [id, worker] = args;
      if (!id || !worker) usage();
      console.log(store.heartbeat(id, worker));
      break;
    }
    case 'complete': {
      const [id, stageId, worker, exitCode, errorCode, confirmation] = args;
      if (!id || !stageId || !worker || !exitCode || !/^-?\d+$/.test(exitCode)) usage();
      const stage = store.stages(id).find((item) => item.id === stageId);
      if (!stage) throw new Error('stage not found');
      if (stage.key === 'acceptance') throw new Error('use the explicit accept command for human acceptance');
      if (Number(exitCode) === 0 && confirmation !== 'CONFIRM-MANUAL-STAGE-OVERRIDE') {
        throw new Error('manual stage success requires CONFIRM-MANUAL-STAGE-OVERRIDE');
      }
      store.completeStage(id, stageId, worker, { exitCode: Number(exitCode), errorCode: errorCode ?? null });
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'repair': {
      const [id, actor] = args;
      if (!id || !actor) usage();
      store.startRepair(id, actor);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'accept': {
      const [id, worker, confirmation] = args;
      if (!id || !worker || confirmation !== 'CONFIRM-CI-AND-REVIEW') usage();
      const task = store.get(id);
      if (!task?.worktreePath) throw new Error('task and prepared worktree are required for acceptance');
      const stages = store.stages(id);
      const acceptance = stages.find((stage) => stage.key === 'acceptance');
      if (!acceptance || acceptance.status !== 'pending' || !stages.filter((stage) => stage.key !== 'acceptance').every((stage) => stage.status === 'passed')) {
        throw new Error('all implementation, review and QA stages must pass before human acceptance');
      }

      const branch = gitOutput(task.worktreePath, ['branch', '--show-current']);
      if (branch !== task.branch) throw new Error('worktree branch does not match the task branch');
      const dirty = gitOutput(task.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']);
      if (dirty) throw new Error('worktree must be clean before CI acceptance');
      const commitSha = gitOutput(task.worktreePath, ['rev-parse', 'HEAD']);
      const repository = process.env.AGENT_HARNESS_GITHUB_REPO;
      const token = process.env.AGENT_HARNESS_GITHUB_TOKEN ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
      if (!repository || !token) throw new Error('AGENT_HARNESS_GITHUB_REPO and a read-only GitHub token are required');
      const evidence = await verifyGitHubAcceptance({ repository, branch, commitSha, token });
      if (gitOutput(task.worktreePath, ['branch', '--show-current']) !== task.branch ||
          gitOutput(task.worktreePath, ['rev-parse', 'HEAD']) !== commitSha ||
          gitOutput(task.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all'])) {
        throw new Error('worktree changed during GitHub CI verification; acceptance was not recorded');
      }

      const stateRoot = stateDirectoryPath;
      const relativePath = `tasks/${id}/github-ci-${evidence.workflowRunId}.json`;
      const evidencePath = resolve(stateRoot, relativePath);
      const rel = relative(stateRoot, evidencePath);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('CI evidence path escaped Harness state');
      await mkdir(dirname(evidencePath), { recursive: true, mode: 0o700 });
      const evidenceContent = JSON.stringify(evidence, null, 2) + '\n';
      await writeFile(evidencePath, evidenceContent, { encoding: 'utf8', mode: 0o600 });
      const evidenceSha = createHash('sha256').update(evidenceContent).digest('hex');
      store.recordArtifact(id, acceptance.id, 'github_ci_evidence', relativePath, evidenceSha, worker);

      const claim = store.claimNext(id, worker);
      if (!claim || claim.stage.key !== 'acceptance') throw new Error('task is not waiting for human acceptance');
      store.completeStage(id, claim.stage.id, worker, { exitCode: 0 });
      store.claimNext(id, worker);
      console.log(JSON.stringify({ task: store.get(id), githubEvidence: evidence }, null, 2));
      break;
    }
    case 'answer': {
      const [id, actor, ...rest] = args;
      const text = rest.join(' ').trim();
      if (!id || !actor || !text || text.length > 4_000) usage();
      const task = store.get(id);
      const stage = store.stages(id).find((item) => item.key === 'grill');
      if (!task || !stage || task.status !== 'blocked' || task.currentStage !== 'grill') {
        throw new Error('task is not waiting for a grill answer');
      }
      const relativePath = `tasks/${id}/grill-answer-${Date.now()}.md`;
      const full = resolve(stateDirectoryPath, relativePath);
      await mkdir(dirname(full), { recursive: true, mode: 0o700 });
      await writeFile(full, text, { encoding: 'utf8', mode: 0o600 });
      store.recordArtifact(id, stage.id, 'grill_answer', relativePath, createHash('sha256').update(text).digest('hex'), actor);
      store.resumeAfterInput(id, actor);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'approve-spec': {
      const [id, actor, confirmation] = args;
      if (!id || !actor || confirmation !== 'APPROVE-SPEC') usage();
      store.completeHumanGate(id, 'spec_approval', actor, confirmation, await latestArtifactSha(store, stateDirectoryPath, id, 'specification'));
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'approve-result': {
      const [id, actor, confirmation] = args;
      if (!id || !actor || confirmation !== 'ACCEPT-RESULT') usage();
      const subject = await verifiedLatestArtifact(store, stateDirectoryPath, id, 'qa');
      const evidence = await verifiedLatestArtifact(store, stateDirectoryPath, id, 'qa_worktree');
      const task = store.get(id);
      if (!task?.worktreePath) throw new Error('task and prepared worktree are required for acceptance');
      await verifyQaWorktree(task.worktreePath, task.branch, subject.sha256, evidence.body);
      store.completeHumanGate(id, 'acceptance', actor, confirmation, subject.sha256);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'revise-spec': {
      const [id, actor] = args;
      if (!id || !actor) usage();
      store.reviseSpecification(id, actor);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'reopen': {
      const [id, actor] = args;
      if (!id || !actor) usage();
      store.reopenForChanges(id, actor);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    case 'cancel': {
      const [id, actor] = args;
      if (!id || !actor) usage();
      store.cancel(id, actor);
      console.log(JSON.stringify(store.get(id), null, 2));
      break;
    }
    default:
      usage();
  }
} finally {
  db.close();
}

function gitOutput(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (!result.success) throw new Error(`git ${args[0]} failed during acceptance verification`);
  return result.stdout.toString().trim();
}

async function latestArtifactSha(taskStore: TaskStore, stateRoot: string, taskId: string, kind: string): Promise<string> {
  return (await verifiedLatestArtifact(taskStore, stateRoot, taskId, kind)).sha256;
}

async function verifiedLatestArtifact(taskStore: TaskStore, stateRoot: string, taskId: string, kind: string): Promise<{ sha256: string; body: string }> {
  const artifact = taskStore.artifacts(taskId).filter((item) => item.kind === kind).at(-1);
  if (!artifact) throw new Error(`missing ${kind} artifact`);
  const full = resolve(stateRoot, artifact.relativePath);
  const rel = relative(stateRoot, full);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('artifact path escaped Harness state');
  const body = await readFile(full);
  const actual = createHash('sha256').update(body).digest('hex');
  if (actual !== artifact.sha256) throw new Error('artifact bytes do not match the stored sha256');
  return { sha256: actual, body: body.toString('utf8') };
}

function usage(): never {
  console.error(`Agent Harness task state CLI

Usage:
  bun scripts/agent-harness/cli.ts create "<feature request>" <feature-branch>
  bun scripts/agent-harness/cli.ts feature "<feature request>" <feature-branch>
  bun scripts/agent-harness/cli.ts show <task-id>
  bun scripts/agent-harness/cli.ts prepare <task-id> <repository-root> <base-commit-sha>
  bun scripts/agent-harness/cli.ts run <task-id>
  bun scripts/agent-harness/cli.ts answer <task-id> <actor> "<one answer>"
  bun scripts/agent-harness/cli.ts approve-spec <task-id> <actor> APPROVE-SPEC
  bun scripts/agent-harness/cli.ts revise-spec <task-id> <actor>
  bun scripts/agent-harness/cli.ts approve-result <task-id> <actor> ACCEPT-RESULT
  bun scripts/agent-harness/cli.ts reopen <task-id> <actor>
  bun scripts/agent-harness/cli.ts claim <task-id> <worker-id>
  bun scripts/agent-harness/cli.ts heartbeat <task-id> <worker-id>
  bun scripts/agent-harness/cli.ts complete <task-id> <stage-id> <worker-id> <exit-code> [error-code] [CONFIRM-MANUAL-STAGE-OVERRIDE]
  bun scripts/agent-harness/cli.ts repair <task-id> <actor>
  bun scripts/agent-harness/cli.ts accept <task-id> <worker-id> CONFIRM-CI-AND-REVIEW
  bun scripts/agent-harness/cli.ts cancel <task-id> <actor>

Database: ${databasePath}
Stages: ${['discovery','specification','planning','test_design','implementation','integration','review','qa','acceptance'].join(' → ')}
`);
  process.exit(2);
}
