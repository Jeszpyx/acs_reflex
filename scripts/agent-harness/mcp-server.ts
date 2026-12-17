import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isAbsolute, relative } from 'node:path';
import type { StageRole } from './task-store';
import { authorizeFileAccess, type FileScope } from './file-policy';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_FILE_BYTES = 200 * 1024;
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
  'scripts',
] as const;

export interface GatewayConfig {
  readonly repositoryRoot: string;
  readonly role: StageRole;
  readonly branch: string;
  readonly scope: FileScope;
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
        instructions: 'Repository access is mediated by this gateway. Use read_file to inspect source. Use write_file only for scoped feature changes. The shell is read-only. Never attempt to bypass file policy, access secrets, migrations, production configuration, biometric data, or device credentials.',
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
  try {
    const result = await callTool(name, args as Record<string, unknown>, config);
    return { jsonrpc: '2.0', id: request.id ?? null, result: { content: [{ type: 'text', text: result }], isError: false } };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'tool call failed';
    return { jsonrpc: '2.0', id: request.id ?? null, result: { content: [{ type: 'text', text: message }], isError: true } };
  }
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
  return tools;
}

async function callTool(name: string, args: Record<string, unknown>, config: GatewayConfig): Promise<string> {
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

function containsCredentialMaterial(value: string): boolean {
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i.test(value);
}

function redact(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
}

async function runStdioServer(): Promise<void> {
  const config = gatewayConfigFromEnvironment();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(line) as JsonRpcRequest;
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
      continue;
    }
    const response = await handleGatewayRequest(request, config);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
}

if (import.meta.main) {
  runStdioServer().catch((error: unknown) => {
    process.stderr.write('ACS Agent Tool Gateway failed closed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
    process.exitCode = 1;
  });
}
