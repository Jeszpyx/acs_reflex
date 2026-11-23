import { fileURLToPath } from 'node:url';

/**
 * The real server in a child process (step 126; stage2 plan, «Тестирование»,
 * «Устойчивость»): started by `main.ts` with background device work on, and
 * stopped the two ways a Pi stops it — SIGTERM (systemd, `TimeoutStopSec=30`)
 * and SIGKILL (power cut, OOM). An in-process Nest app cannot be killed: what
 * survives a kill is only what reached the database and the terminals.
 *
 * Output is collected, never printed: a failed test shows it on request
 * (`output`), and the device layer logs no bodies or passwords anyway
 * (AGENTS.md, «Устройства», п. 1).
 */
export class ServerProcess {
  private readonly lines: string[] = [];
  private readonly exited: Promise<number>;
  /** Where the output stood when the stop was asked — what the shutdown said starts there. */
  private stopMark: number | null = null;

  private constructor(
    private readonly child: ReturnType<typeof Bun.spawn>,
    readonly baseUrl: string,
  ) {
    for (const stream of [child.stdout, child.stderr]) void this.drain(stream as ReadableStream<Uint8Array>);
    this.exited = child.exited;
  }

  /**
   * Starts the server on a free port and waits until `/api/health` answers.
   * `env` is the whole configuration (env.schema.ts) on top of the parent's
   * environment; the repository root is the working directory, as for
   * `bun run dev:server` (the root tsconfig carries the decorator options).
   */
  static async start(env: Record<string, string>, options: { readyTimeoutMs?: number } = {}): Promise<ServerProcess> {
    const port = await freePort();
    const entry = fileURLToPath(new URL('./server-process.main.ts', import.meta.url));
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const child = Bun.spawn(['bun', entry], {
      cwd: root,
      env: { ...process.env, ...env, PORT: String(port) },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const server = new ServerProcess(child, `http://127.0.0.1:${port}/api`);
    const deadline = Date.now() + (options.readyTimeoutMs ?? 60_000);
    for (;;) {
      if (child.exitCode !== null) throw new Error(`Server exited at start (${child.exitCode}):\n${server.output}`);
      const healthy = await fetch(`${server.baseUrl}/health`).then(
        () => true,
        () => false,
      );
      if (healthy) return server;
      if (Date.now() > deadline) {
        server.kill();
        throw new Error(`Server did not answer within the start timeout:\n${server.output}`);
      }
      await Bun.sleep(200);
    }
  }

  get output(): string {
    return this.lines.join('');
  }

  /** Output since the stop was asked — what the shutdown said. */
  get outputSinceStop(): string {
    return this.stopMark === null ? '' : this.lines.slice(this.stopMark).join('');
  }

  /** SIGKILL: nothing runs after it — no hook, no flush, no `$disconnect`. */
  kill(): Promise<number> {
    this.child.kill('SIGKILL');
    return this.exited;
  }

  /**
   * SIGTERM, as systemd stops the service; resolves with how long the process
   * took to exit.
   */
  async terminate(): Promise<number> {
    return (await this.signal('SIGTERM')).ms;
  }

  /**
   * Sends a stop signal and waits for the exit. On Windows the signal would
   * terminate the process outright, so the server is asked over stdin to
   * raise the same handler (server-process.main.ts).
   */
  async signal(signal: 'SIGTERM' | 'SIGINT'): Promise<{ ms: number; exitCode: number }> {
    this.stopMark = this.lines.length;
    const asked = performance.now();
    if (process.platform === 'win32') {
      const stdin = this.child.stdin as import('bun').FileSink;
      stdin.write(`${signal}\n`);
      await stdin.flush();
    } else {
      this.child.kill(signal);
    }
    const exitCode = await this.exited;
    return { ms: performance.now() - asked, exitCode };
  }

  private async drain(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of stream) this.lines.push(decoder.decode(chunk, { stream: true }));
  }
}

/** A port nobody listens on right now: the OS picks it, we let it go. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}
