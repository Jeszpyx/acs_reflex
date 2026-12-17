import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import type { StageRole } from './task-store';

export type FileOperation = 'read' | 'write';
export interface FileScope {
  /** Repository-relative roots allowed for this worker; current adapter supplies a conservative default allowlist, not planner-derived task scopes. */
  readonly paths: readonly string[];
}
export interface FileAccessRequest {
  readonly repositoryRoot: string;
  readonly candidatePath: string;
  readonly operation: FileOperation;
  readonly role: StageRole;
  readonly branch: string;
  readonly scope: FileScope;
}
export type FileAccessResult =
  | { readonly allowed: true; readonly resolvedPath: string }
  | { readonly allowed: false; readonly reason: string };

const READ_ONLY_ROLES = new Set<StageRole>(['explorer', 'architect', 'planner', 'reviewer', 'qa_verifier', 'acceptance']);
const WRITE_ROLES = new Set<StageRole>(['test_engineer', 'implementation', 'integration']);
const SECRET_NAME = /(^|\/)(\.env(?:\..*)?|[^/]*\.(?:pem|key|pfx|p12)|credentials?[^/]*|secrets?[^/]*)$/i;
const PROTECTED_SEGMENTS = new Set(['.git', 'node_modules', 'generated', 'data', 'photos', 'secrets', 'private', 'biometric', 'biometrics', 'faces', 'face-templates']);
const MIGRATION_PATH = /(^|\/)packages\/server\/prisma\/migrations(\/|$)/;
const READ_PROTECTED_PATH = /(^|\/)(?:deploy\/(?:release|prod|production)|licenses\/private)(\/|$)/;
const WRITE_PROTECTED_PATH = /(^|\/)(?:deploy\/(?:release|prod|production)|licenses\/private|\.github\/workflows|scripts\/agent-harness|docs\/(?:adr|plan|engineering\/agent-harness)|\.agents\/skills|AGENTS\.md)(\/|$)/;
const FEATURE_BRANCH = /^(?:feat|fix|chore|docs|test|refactor|perf|agent)\/[a-z0-9][a-z0-9._/-]*$/i;

export async function authorizeFileAccess(request: FileAccessRequest): Promise<FileAccessResult> {
  if (request.operation === 'write' && !FEATURE_BRANCH.test(request.branch)) {
    return { allowed: false, reason: 'writes require an approved feature branch prefix' };
  }
  if (request.operation === 'write' && READ_ONLY_ROLES.has(request.role)) {
    return { allowed: false, reason: 'role is read-only' };
  }
  if (request.operation === 'write' && !WRITE_ROLES.has(request.role)) {
    return { allowed: false, reason: 'role is not permitted to write files' };
  }

  const root = await realpath(request.repositoryRoot);
  const lexical = resolve(root, request.candidatePath);
  if (!isWithin(root, lexical)) return { allowed: false, reason: 'path escapes repository root' };

  const relativePath = relative(root, lexical).split(sep).join('/');
  if (!relativePath || SECRET_NAME.test(relativePath)) {
    return { allowed: false, reason: 'sensitive path is not accessible to agents' };
  }
  if (relativePath.split('/').some((segment) => PROTECTED_SEGMENTS.has(segment))) {
    return { allowed: false, reason: 'protected repository path is not accessible to agents' };
  }
  if (READ_PROTECTED_PATH.test(relativePath)) {
    return { allowed: false, reason: 'production secrets and private license paths are not accessible to agents' };
  }
  if (request.operation === 'write' && MIGRATION_PATH.test(relativePath)) {
    return { allowed: false, reason: 'database migrations require a separate human-reviewed workflow' };
  }
  if (request.operation === 'write' && WRITE_PROTECTED_PATH.test(relativePath)) {
    return { allowed: false, reason: 'policy, CI and production configuration paths require human review' };
  }

  let actualPath: string;
  try {
    actualPath = await realpath(lexical);
    const info = await stat(actualPath);
    if (!info.isFile()) return { allowed: false, reason: 'only regular files may be accessed' };
  } catch {
    if (request.operation === 'read') return { allowed: false, reason: 'file does not exist' };
    // New files are allowed only inside an existing, canonical parent directory.
    try {
      actualPath = resolve(await realpath(resolve(lexical, '..')), lexical.split(/[\\/]/).at(-1)!);
    } catch {
      return { allowed: false, reason: 'parent directory must exist before file creation' };
    }
  }
  if (!isWithin(root, actualPath)) return { allowed: false, reason: 'resolved symlink escapes repository root' };

  if (request.operation === 'write') {
    const inScope = request.scope.paths.some((entry) => {
      const allowedRoot = resolve(root, entry);
      return isWithin(allowedRoot, actualPath);
    });
    if (!inScope) return { allowed: false, reason: 'write is outside the worker file scope' };
  }
  return { allowed: true, resolvedPath: actualPath };
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
