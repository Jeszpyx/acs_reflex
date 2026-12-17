import { chmod, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { TaskStore } from './task-store';
import { GitWorktreeManager } from './worktree-manager';
import { FeatureOrchestrator } from './orchestrator';
const databasePath = resolve(process.env.AGENT_HARNESS_DB ?? '.agent-harness/state.sqlite');
await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') await chmod(dirname(databasePath), 0o700);
const db = new Database(databasePath, { create: true, strict: true });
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
      console.log(JSON.stringify({ task, stages: store.stages(id), events: store.events(id) }, null, 2));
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
      const codexHome = process.env.CODEX_HOME;
      if (!id || !codexHome) usage();
      const orchestrator = new FeatureOrchestrator({
        store,
        codexHome,
        stateDirectory: process.env.AGENT_HARNESS_STATE_DIR ?? dirname(databasePath),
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
      const stages = store.stages(id);
      const acceptance = stages.find((stage) => stage.key === 'acceptance');
      if (!acceptance || acceptance.status !== 'pending' || !stages.filter((stage) => stage.key !== 'acceptance').every((stage) => stage.status === 'passed')) {
        throw new Error('all implementation, review and QA stages must pass before human acceptance');
      }
      const claim = store.claimNext(id, worker);
      if (!claim || claim.stage.key !== 'acceptance') {
        throw new Error('task is not waiting for human acceptance');
      }
      store.completeStage(id, claim.stage.id, worker, { exitCode: 0 });
      store.claimNext(id, worker);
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

function usage(): never {
  console.error(`Agent Harness task state CLI

Usage:
  bun scripts/agent-harness/cli.ts create "<feature request>" <feature-branch>
  bun scripts/agent-harness/cli.ts show <task-id>
  bun scripts/agent-harness/cli.ts prepare <task-id> <repository-root> <base-commit-sha>
  bun scripts/agent-harness/cli.ts run <task-id>  # requires root-owned /etc/acs-agent-harness/isolation.json and CODEX_HOME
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
