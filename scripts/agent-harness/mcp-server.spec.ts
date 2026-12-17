import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { handleGatewayRequest, type GatewayConfig } from './mcp-server';

let root = '';
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = '';
});

async function fixture(role: GatewayConfig['role'] = 'implementation'): Promise<GatewayConfig> {
  root = await mkdtemp(join(tmpdir(), 'acs-agent-gateway-'));
  await mkdir(join(root, 'packages/server/src'), { recursive: true });
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'scripts/agent-harness'), { recursive: true });
  await mkdir(join(root, '.agents/skills/docs-research'), { recursive: true });
  await mkdir(join(root, 'docs/adr'), { recursive: true });
  await writeFile(join(root, 'AGENTS.md'), 'Canonical agent rules');
  await writeFile(join(root, '.agents/skills/docs-research/SKILL.md'), 'Docs research skill');
  await writeFile(join(root, 'docs/adr/0001-example.md'), 'Architecture decision');
  await writeFile(join(root, 'scripts/agent-harness/file-policy.ts'), 'Protected runtime source');
  await writeFile(join(root, 'packages/server/src/service.ts'), 'export const value = 1;');
  await writeFile(join(root, '.env'), 'TOKEN=secret');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { 'docs:check': 'echo gateway-check-ok' } }));
  return {
    repositoryRoot: root,
    role,
    branch: 'feat/gateway-test',
    scope: { paths: ['packages/server/src', 'docs', 'scripts'] },
  };
}

function request(id: number, method: string, params?: Record<string, unknown>) {
  return { jsonrpc: '2.0' as const, id, method, ...(params ? { params } : {}) };
}

describe('ACS Agent Tool Gateway', () => {
  it('initializes with explicit server instructions and exposes read tools to every role', async () => {
    const config = await fixture('reviewer');
    const init = await handleGatewayRequest(request(1, 'initialize'), config);
    expect(init?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'acs-agent-tool-gateway' },
    });
    const list = await handleGatewayRequest(request(2, 'tools/list'), config);
    expect((list?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(['read_file']);
  });

  it('allows read-only roles to read source but denies write tools', async () => {
    const config = await fixture('reviewer');
    const read = await handleGatewayRequest(request(3, 'tools/call', { name: 'read_file', arguments: { path: 'packages/server/src/service.ts' } }), config);
    expect(read?.result).toMatchObject({ isError: false });
    const write = await handleGatewayRequest(request(4, 'tools/call', { name: 'write_file', arguments: { path: 'packages/server/src/service.ts', content: 'x' } }), config);
    expect(write?.result).toMatchObject({ isError: true });
    expect(await readFile(join(root, 'packages/server/src/service.ts'), 'utf8')).toContain('value = 1');
  });

  it('exposes only fixed checks to QA and runs them with a sanitized environment', async () => {
    const config = await fixture('qa_verifier');
    const list = await handleGatewayRequest(request(11, 'tools/list'), config);
    expect((list?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(['read_file', 'run_check']);
    const check = await handleGatewayRequest(request(12, 'tools/call', { name: 'run_check', arguments: { check: 'docs' } }), config);
    expect(check?.result).toMatchObject({ isError: false });
    expect(JSON.stringify(check?.result)).toContain('exitCode=0');
    expect(JSON.stringify(check?.result)).toContain('gateway-check-ok');
    const arbitrary = await handleGatewayRequest(request(13, 'tools/call', { name: 'run_check', arguments: { check: 'release' } }), config);
    expect(arbitrary?.result).toMatchObject({ isError: true });
  });


  it('serves newline-delimited MCP initialize and tools/list over stdio', async () => {
    const protocolRoot = await mkdtemp(join(tmpdir(), 'acs-agent-mcp-protocol-'));
    try {
      const init = Bun.spawnSync(['git', 'init', '-b', 'feat/mcp-protocol-test'], {
        cwd: protocolRoot, stdout: 'pipe', stderr: 'pipe',
      });
      expect(init.success).toBe(true);
      const serverPath = fileURLToPath(new URL('./mcp-server.ts', import.meta.url));
      const child = Bun.spawn([process.execPath, serverPath], {
        cwd: protocolRoot,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: protocolRoot,
          HARNESS_ROLE: 'reviewer',
          HARNESS_FILE_SCOPES: '[]',
        },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
      );
      child.stdin.end();
      const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(exitCode).toBe(0);
      const responses = output.trim().split('\n').map((line) => JSON.parse(line) as { id: number; result: { tools?: Array<{ name: string }>; protocolVersion?: string } });
      expect(responses).toHaveLength(2);
      expect(responses[0]).toMatchObject({ id: 1, result: { protocolVersion: '2025-03-26' } });
      expect(responses[1]).toMatchObject({ id: 2, result: { tools: [{ name: 'read_file' }] } });
    } finally {
      await rm(protocolRoot, { recursive: true, force: true });
    }
  });

  it('allows scoped feature writes atomically', async () => {
    const config = await fixture('implementation');
    const response = await handleGatewayRequest(request(5, 'tools/call', { name: 'write_file', arguments: { path: 'packages/server/src/new.ts', content: 'export const safe = true;' } }), config);
    expect(response?.result).toMatchObject({ isError: false });
    expect(await readFile(join(root, 'packages/server/src/new.ts'), 'utf8')).toContain('safe = true');
  });

  it('denies out-of-scope, secret, migration, runtime and traversal paths', async () => {
    const config = await fixture('implementation');
    for (const path of ['AGENTS.md', '.env', 'scripts/agent-harness/mcp-server.ts', '../outside.ts', 'packages/server/prisma/migrations/1_init.sql']) {
      const response = await handleGatewayRequest(request(6, 'tools/call', { name: 'write_file', arguments: { path, content: 'x' } }), config);
      expect(response?.result).toMatchObject({ isError: true });
    }
  });

  it('rejects credential material in proposed source changes and redacts it on reads', async () => {
    const config = await fixture('implementation');
    const token = 'ghp_' + 'a'.repeat(30);
    const write = await handleGatewayRequest(request(7, 'tools/call', { name: 'write_file', arguments: { path: 'packages/server/src/token.ts', content: 'const token = ' + JSON.stringify(token) + ';' } }), config);
    expect(write?.result).toMatchObject({ isError: true });
    const authWrite = await handleGatewayRequest(request(16, 'tools/call', { name: 'write_file', arguments: { path: 'packages/server/src/auth.ts', content: \"const header = 'Authorization: \\\"Digest abcdefghijklmnopqrstuvwxyz\\\"';\" } }), config);
    expect(authWrite?.result).toMatchObject({ isError: true });
    await writeFile(join(root, 'packages/server/src/leak.ts'), "const header = 'Bearer " + 'a'.repeat(30) + "'; const cfg = { pin: '1234', password: 'secret-value', pinLength: 4, Authorization: 'Digest bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };");
    const read = await handleGatewayRequest(request(8, 'tools/call', { name: 'read_file', arguments: { path: 'packages/server/src/leak.ts' } }), config);
    expect(JSON.stringify(read?.result)).not.toContain('a'.repeat(30));
    expect(JSON.stringify(read?.result)).not.toContain('1234');
    expect(JSON.stringify(read?.result)).not.toContain('secret-value');
    expect(JSON.stringify(read?.result)).not.toContain('b'.repeat(32));
    expect(JSON.stringify(read?.result)).toContain('pinLength: 4');
    expect(JSON.stringify(read?.result)).toContain('[REDACTED]');
  });


  it('allows reading canonical instructions and skills while denying writes to them', async () => {
    const config = await fixture('implementation');
    for (const path of ['AGENTS.md', '.agents/skills/docs-research/SKILL.md', 'docs/adr/0001-example.md', 'scripts/agent-harness/file-policy.ts']) {
      const read = await handleGatewayRequest(request(14, 'tools/call', { name: 'read_file', arguments: { path } }), config);
      expect(read?.result).toMatchObject({ isError: false });
    }
    const write = await handleGatewayRequest(request(15, 'tools/call', { name: 'write_file', arguments: { path: 'AGENTS.md', content: 'weakened rules' } }), config);
    expect(write?.result).toMatchObject({ isError: true });
  });

  it('rejects unknown tools and malformed arguments', async () => {
    const config = await fixture('implementation');
    const unknown = await handleGatewayRequest(request(9, 'tools/call', { name: 'run_shell', arguments: { command: 'rm -rf .' } }), config);
    expect(unknown?.result).toMatchObject({ isError: true });
    const malformed = await handleGatewayRequest(request(10, 'tools/call', { name: 'read_file', arguments: { path: '../secret' } }), config);
    expect(malformed?.result).toMatchObject({ isError: true });
  });
});
