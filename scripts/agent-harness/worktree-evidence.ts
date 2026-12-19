import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

function git(root: string, args: string[]): Buffer {
  const result = Bun.spawnSync(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'ignore' });
  if (!result.success) throw new Error(`git ${args[0]} failed while verifying the QA worktree`);
  return Buffer.from(result.stdout);
}

export async function fingerprintWorktree(root: string, branch: string): Promise<string> {
  const actualBranch = git(root, ['branch', '--show-current']).toString('utf8').trim();
  if (actualBranch !== branch) throw new Error('QA worktree branch does not match the task');
  const hash = createHash('sha256');
  const add = (bytes: string | Buffer) => hash.update(`${Buffer.byteLength(bytes)}:`).update(bytes);
  add(actualBranch);
  add(git(root, ['rev-parse', 'HEAD']));
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames'];
  add(git(root, [...args, '--cached', 'HEAD', '--']));
  add(git(root, [...args, 'HEAD', '--']));
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', '.', ':(exclude).agent-harness/**']);
  for (const path of untracked.toString('utf8').split('\0').filter(Boolean).sort()) {
    const full = resolve(root, path);
    if (!full.startsWith(resolve(root) + sep)) throw new Error('untracked path is outside the QA worktree');
    const info = await lstat(full);
    add(path);
    add(String(info.mode));
    if (info.isSymbolicLink()) add(await readlink(full));
    else if (info.isFile()) add(await readFile(full));
    else throw new Error('unsupported file in the QA worktree');
  }
  return hash.digest('hex');
}

export async function verifyQaWorktree(root: string, branch: string, qaSha256: string, evidence: string): Promise<void> {
  const recorded = JSON.parse(evidence) as { qaSha256?: string; fingerprint?: string } | null;
  if (recorded?.qaSha256 !== qaSha256 || recorded.fingerprint !== await fingerprintWorktree(root, branch)) {
    throw new Error('QA worktree changed or does not match the report; rerun verification before acceptance');
  }
}
