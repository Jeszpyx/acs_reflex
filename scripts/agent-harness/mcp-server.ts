import { randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { StageRole } from './task-store';
import { authorizeFileAccess, type FileScope } from './file-policy';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_FILE_BYTES = 200 * 1024;
const MAX_CHECK_OUTPUT = 100 * 1024;
const CHECK_TIMEOUT_MS = 10 * 60_000;
const CHECKS = { typecheck: 'typecheck', ui: 'ui:check', docs: 'docs:check', harness: 'agent:task:typecheck' } as const;
type CheckName = keyof typeof CHECKS;
const CHECK_ROLES = new Set<StageRole>(['test_engineer', 'implementation', 'integration', 'qa_verifier']);
const WRITE_ROLES = new Set<StageRole>(['test_engineer', 'implementation', 'integration']);
const ROLES = new Set<StageRole>([
  'explorer', 'architect', 'planner', 'test_engineer', 'implementation',
  'integration', 'reviewer', 'qa_verifier', 'acceptance',
]);
const DEFAULT_SCOPES = [
  'packages/server/src',
  'packages/client/src',
  'packages/shared/src',
  'docs',
] as const;

export interface GatewayAuditEvent {
  readonly tool: string;
  readonly resource: string;
  readonly outcome: 'requested' | 'succeeded' | 'denied';
}
export interface GatewayConfig {
  readonly repositoryRoot: string;
  readonly role: StageRole;
  readonly branch: string;
  readonly scope: FileScope;
  readonly audit?: (event: GatewayAuditEvent) => void;
}
interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}
type JsonRpcResponse = {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
};

export function gatewayConfigFromEnvironment(): GatewayConfig {
  const role = process.env.HARNESS_ROLE;
  if (!role || !ROLES.has(role as StageRole)) throw new Error('MCP gateway requires a valid HARNESS_ROLE');
  const branchResult = Bun.spawnSync(['git', 'branch', '--show-current'], { cwd: process.cwd(), stdout: 'pipe', stderr: 'ignore' });
  const branchName = branchResult.success ? branchResult.stdout.toString().trim() : '';
  if (!branchName || branchName === 'HEAD') throw new Error('MCP gateway requires an attached feature branch');
  let paths: readonly string[] = DEFAULT_SCOPES;
  const rawScopes = process.env.HARNESS_FILE_SCOPES;
  if (rawScopes) {
    const parsed: unknown = JSON.parse(rawScopes);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('HARNESS_FILE_SCOPES must be a JSON array of non-empty relative paths');
    }
    paths = parsed;
  }
  if (paths.some((item) => isAbsolute(item) || item.split(/[\\/]/).includes('..'))) {
    throw new Error('MCP gateway file scopes must be repository-relative and cannot traverse parents');
  }
  return { repositoryRoot: process.cwd(), role: role as StageRole, branch: branchName, scope: { paths } };
}

export async function handleGatewayRequest(request: JsonRpcRequest, config: GatewayConfig): Promise<JsonRpcResponse | null> {
  if (request.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: request.id ?? null, error: { code: -32600, message: 'invalid JSON-RPC version' } };
  if (request.id === undefined && request.method.startsWith('notifications/')) return null;
  if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id ?? null, result: {} };
  if (request.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: request.id ?? null,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'acs-agent-tool-gateway', version: '1.0.0' },
        instructions: 'Repository access is mediated by this gateway. Use read_file to inspect source and write_file only for scoped feature changes. The shell is read-only. run_check exposes only fixed local checks (typecheck, UI check, docs check, Harness typecheck); it never runs arbitrary commands, tests requiring DB access, migrations, deployment, or device operations. Never attempt to bypass file policy or access secrets, production configuration, biometric data, or device credentials.',
      },
    };
  }
  if (request.method === 'tools/list') {
    return { jsonrpc: '2.0', id: request.id ?? null, result: { tools: toolsForRole(config.role) } };
  }
  if (request.method !== 'tools/call') {
    return { jsonrpc: '2.0', id: request.id ?? null, error: { code: -32601, message: 'method not found' } };
  }
  const params = request.params ?? {};
  const name = params.name;
  const args = params.arguments;
  if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { jsonrpc: '2.0', id: request.id ?? null, error: { code: -32602, message: 'invalid tool call parameters' } };
  }
  const auditEvent = { tool: safeAuditValue(name), resource: auditResource(name, args as Record<string, unknown>) };
  config.audit?.({ ...auditEvent, outcome: 'requested' });
  let result: string;
  try {
    result = await callTool(name, args as Record<string, unknown>, config);
  } catch (error) {
    config.audit?.({ ...auditEvent, outcome: 'denied' });
    const message = error instanceof Error ? error.message : 'tool call failed';
    return { jsonrpc: '2.0', id: request.id ?? null, result: { content: [{ type: 'text', text: message }], isError: true } };
  }
  config.audit?.({ ...auditEvent, outcome: 'succeeded' });
  return { jsonrpc: '2.0', id: request.id ?? null, result: { content: [{ type: 'text', text: result }], isError: false } };
}

function toolsForRole(role: StageRole): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = [{
    name: 'read_file',
    description: 'Read a UTF-8 repository file allowed by ACS file policy. Secret, biometric, production and migration paths are denied.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Repository-relative file path' } },
      required: ['path'],
      additionalProperties: false,
    },
  }];
  if (WRITE_ROLES.has(role)) {
    tools.push({
      name: 'write_file',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      description: 'Atomically create or replace one UTF-8 file inside the assigned feature scope. The gateway enforces role, branch, path, secret and migration restrictions.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative file path; parent directory must already exist' },
          content: { type: 'string', description: 'Complete UTF-8 file content, maximum 200 KiB' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    });
  }
  if (CHECK_ROLES.has(role)) {
    tools.push({
      name: 'run_check',
      description: 'Run one fixed, non-deploying local check with a sanitized environment. Arbitrary commands, database tests, migrations, deployment and device operations are not available.',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { check: { type: 'string', enum: ['typecheck', 'ui', 'docs', 'harness'] } },
        required: ['check'],
        additionalProperties: false,
      },
    });
  }
  return tools;
}

async function callTool(name: string, args: Record<string, unknown>, config: GatewayConfig): Promise<string> {
  if (name === 'run_check') {
    if (!CHECK_ROLES.has(config.role)) throw new Error('role is not permitted to run checks');
    const check = args.check;
    if (typeof check !== 'string' || !Object.hasOwn(CHECKS, check)) throw new Error('check is not allowlisted');
    return runCheck(check as CheckName, config.repositoryRoot);
  }
  if (name !== 'read_file' && name !== 'write_file') throw new Error('tool is not available');
  const path = args.path;
  if (typeof path !== 'string' || !path.trim() || isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
    throw new Error('path must be a repository-relative path without parent traversal');
  }
  const operation = name === 'read_file' ? 'read' : 'write';
  const access = await authorizeFileAccess({
    repositoryRoot: config.repositoryRoot,
    candidatePath: path,
    operation,
    role: config.role,
    branch: config.branch,
    scope: config.scope,
  });
  if (!access.allowed) throw new Error(access.reason);
  if (name === 'read_file') {
    const info = await stat(access.resolvedPath);
    if (info.size > MAX_FILE_BYTES) throw new Error('file exceeds the 200 KiB read limit');
    const content = await readFile(access.resolvedPath, 'utf8');
    return redact(content);
  }

  if (!WRITE_ROLES.has(config.role)) throw new Error('role is read-only');
  const content = args.content;
  if (typeof content !== 'string') throw new Error('content must be a UTF-8 string');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_FILE_BYTES) throw new Error('file exceeds the 200 KiB write limit');
  if (containsCredentialMaterial(content)) throw new Error('content resembles a credential or private key and was rejected');

  const target = access.resolvedPath;
  const temporary = target + '.agent-gateway-' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
    if (process.platform !== 'win32') await chmod(target, 0o644);
  } finally {
    await rm(temporary, { force: true });
  }
  return 'Wrote ' + bytes + ' bytes to ' + relative(config.repositoryRoot, target).split('\\').join('/');
}


async function readLimited(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    if (!item.value) continue;
    const remaining = limit - size;
    if (remaining > 0) {
      const chunk = item.value.subarray(0, remaining);
      chunks.push(chunk);
      size += chunk.byteLength;
    }
    if (item.value.byteLength > Math.max(0, remaining)) truncated = true;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes) + (truncated ? '\n[output truncated]' : '');
}

async function runCheck(check: CheckName, repositoryRoot: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'acs-agent-check-'));
  const temporary = join(home, 'tmp');
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    TMPDIR: temporary,
    LANG: process.env.LANG ?? 'C.UTF-8',
    NO_COLOR: '1',
  };
  const child = Bun.spawn([process.execPath, 'run', CHECKS[check]], {
    cwd: repositoryRoot,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; child.kill(); }, CHECK_TIMEOUT_MS);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      readLimited(child.stdout, MAX_CHECK_OUTPUT / 2),
      readLimited(child.stderr, MAX_CHECK_OUTPUT / 2),
    ]);
    const output = redact((stdout + '\n' + stderr).slice(-MAX_CHECK_OUTPUT));
    return 'check=' + check + '\nexitCode=' + (timedOut ? 124 : exitCode) + '\n' +
      (timedOut ? 'timedOut=true\n' : '') + output;
  } finally {
    clearTimeout(timeout);
    await rm(home, { recursive: true, force: true });
  }
}

function containsCredentialMaterial(value: string): boolean {
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{24,}|\bBasic\s+[A-Za-z0-9+/=]{16,}|\bAuthorization\s*[:=]\s*['"][^'"\r\n]{8,}['"]/i.test(value);
}

function redact(value: string): string {
  return value
    .replace(/(\bAuthorization\s*[:=]\s*)(['"])[^'"\r\n]{8,}\2/gi, '$1[REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{16,}/gi, 'Basic [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(\b(?:password|passwd|pin|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*)(['"])[^'"\r\n]{3,}\2/gi, '$1[REDACTED]')
    .replace(/(\b(?:password|passwd|pin|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*)\d{4,}/gi, '$1[REDACTED]')
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
}

function safeAuditValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'unknown';
}

function auditResource(tool: string, args: Record<string, unknown>): string {
  const raw = tool === 'run_check' ? args.check : args.path;
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f]/g, '').slice(0, 512);
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

async function runStdioServer(): Promise<void> {
  const config = gatewayConfigFromEnvironment();
  const auditDatabasePath = process.env.HARNESS_AUDIT_DB_PATH;
  const stateRootPath = process.env.HARNESS_STATE_ROOT;
  const taskId = process.env.HARNESS_TASK_ID;
  const stageId = process.env.HARNESS_STAGE_ID;
  if (!auditDatabasePath || !stateRootPath || !taskId || !stageId ||
      !isAbsolute(auditDatabasePath) || !isAbsolute(stateRootPath) ||
      !/^[A-Za-z0-9._:-]{1,80}$/.test(taskId) || !/^[A-Za-z0-9._:-]{1,80}$/.test(stageId)) {
    throw new Error('MCP gateway requires task-scoped durable audit configuration');
  }
  const auditInfo = await lstat(auditDatabasePath).catch(() => null);
  if (!auditInfo?.isFile() || auditInfo.isSymbolicLink() || (auditInfo.mode & 0o077) !== 0) {
    throw new Error('Harness audit database must be a private regular file');
  }
  const [auditPath, stateRoot] = await Promise.all([realpath(auditDatabasePath), realpath(stateRootPath)]);
  if (!isWithin(stateRoot, auditPath)) throw new Error('Harness audit database is outside the private state directory');
  const stateInfo = await stat(stateRoot);
  const getEffectiveUid = process.geteuid;
  if (!stateInfo.isDirectory() || (stateInfo.mode & 0o077) !== 0 ||
      typeof getEffectiveUid !== 'function' || stateInfo.uid !== getEffectiveUid() || auditInfo.uid !== getEffectiveUid()) {
    throw new Error('Harness state directory or audit database ownership is invalid');
  }

  const auditDb = new Database(auditPath, { create: false, strict: true });
  auditDb.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const stageExists = auditDb.query('SELECT 1 AS yes FROM harness_stages WHERE id = ? AND task_id = ?')
    .get(stageId, taskId) as { yes: number } | null;
  if (!stageExists) {
    auditDb.close();
    throw new Error('MCP audit stage does not belong to the task');
  }
  const auditedConfig: GatewayConfig = {
    ...config,
    audit: (event) => {
      auditDb.query(`INSERT INTO harness_events
        (task_id, stage_id, type, actor, from_status, to_status, error_code, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        taskId, stageId, 'tool.' + event.outcome, config.role, event.tool,
        event.resource, event.outcome, new Date().toISOString(),
      );
    },
  };

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      if (!line.trim()) continue;
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(line) as JsonRpcRequest;
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
        continue;
      }
      const response = await handleGatewayRequest(request, auditedConfig);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    }
  } finally {
    auditDb.close();
  }
}

if (import.meta.main) {
  runStdioServer().catch((error: unknown) => {
    process.stderr.write('ACS Agent Tool Gateway failed closed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
    process.exitCode = 1;
  });
}
