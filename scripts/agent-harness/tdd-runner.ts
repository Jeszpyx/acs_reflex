const SAFE_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC', 'LANG',
] as const;

export type TestClassification = 'red_ok' | 'red_invalid' | 'red_not_failing' | 'green_ok' | 'green_failed';

export function classifyTestRun(expectation: 'red' | 'green', exitCode: number, output: string): TestClassification {
  const failedAssertion = /\(fail\)/.test(output);
  const startupError = /SyntaxError|error: Cannot find module|error: Unexpected|ENOENT/i.test(output);
  if (expectation === 'red') {
    if (exitCode === 0) return 'red_not_failing';
    if (!failedAssertion || startupError) return 'red_invalid';
    return 'red_ok';
  }
  if (exitCode === 0 && !failedAssertion && /\b[1-9]\d*\s+pass\b/.test(output) && !startupError) return 'green_ok';
  return 'green_failed';
}

export async function executeAllowlistedTest(
  worktree: string,
  argv: readonly string[],
  timeoutMs = 60_000,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  if (argv[0] !== 'bun' || argv[1] !== 'test' || argv.length < 3) throw new Error('test command is not allowlisted');
  const executable = Bun.which('bun') ?? process.execPath;
  const env: Record<string, string> = { NO_COLOR: '1' };
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value && !/SECRET|TOKEN|PASSWORD|KEY/i.test(key)) env[key] = value;
  }
  const child = Bun.spawn([executable, ...argv.slice(1)], {
    cwd: worktree,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode: timedOut ? 124 : exitCode, output: `${stdout}\n${stderr}`.slice(-100_000) };
  } finally {
    clearTimeout(timer);
  }
}
