import { CURSOR_V1_PLAN, type CursorStageKey, type StageKey } from './task-store';

const CURSOR_STAGE_KEYS = new Set<string>(CURSOR_V1_PLAN.map((stage) => stage.key));

export const SPEC_HEADINGS = [
  '## Problem statement',
  '## Goals',
  '## Non-goals',
  '## Actors',
  '## Domain terminology',
  '## User stories',
  '## Acceptance criteria',
  '## Scenarios',
  '## Error and recovery',
  '## Security',
  '## Data and state',
  '## Observability',
  '## Open questions',
] as const;

export type StageResult =
  | { readonly status: 'COMPLETE' }
  | { readonly status: 'BLOCKED'; readonly restartFrom?: StageKey }
  | { readonly status: 'NEEDS_INPUT' };

export function parseCursorStageResult(message: string): StageResult | null {
  const firstLine = message.split('\n', 1)[0]?.trim();
  if (firstLine === 'RESULT: COMPLETE') return { status: 'COMPLETE' };
  if (firstLine === 'RESULT: NEEDS_INPUT') return { status: 'NEEDS_INPUT' };
  if (firstLine !== 'RESULT: BLOCKED') return null;
  const restartLine = message.split('\n').find((line) => line.startsWith('RESTART_FROM:'));
  const candidate = restartLine?.slice('RESTART_FROM:'.length).trim();
  const restartFrom = candidate && CURSOR_STAGE_KEYS.has(candidate) ? candidate as CursorStageKey : undefined;
  return { status: 'BLOCKED', ...(restartFrom ? { restartFrom } : {}) };
}

export function parseMarkedBlock(message: string, begin: string, end: string): string | null {
  const lines = message.split('\n');
  const starts = lines.flatMap((line, index) => line.trim() === begin ? [index] : []);
  const ends = lines.flatMap((line, index) => line.trim() === end ? [index] : []);
  if (starts.length !== 1 || ends.length !== 1 || ends[0]! <= starts[0]!) return null;
  return lines.slice(starts[0]! + 1, ends[0]!).join('\n');
}

export function parseFileScope(message: string): string[] | null {
  const body = parseMarkedBlock(message, 'FILE_SCOPE_BEGIN', 'FILE_SCOPE_END');
  if (body == null) return null;
  const paths = body.split('\n').map((line) => line.trim().replace(/^-\s*/, '')).filter(Boolean);
  if (paths.length === 0 || paths.length > 100 || paths.some((path) => path.length > 512)) return null;
  return paths;
}

export function parseTestCommand(message: string): string[] | null {
  const body = parseMarkedBlock(message, 'TEST_COMMAND_BEGIN', 'TEST_COMMAND_END');
  if (body == null) return null;
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  const command = lines[0]!;
  if (/[;&|`$<>]/.test(command) || /[\u0000-\u001f]/.test(command)) return null;
  const parts = command.split(/\s+/);
  if (parts[0] !== 'bun' || parts[1] !== 'test' || parts.length < 3 || parts.length > 8) return null;
  const paths = parts.slice(2);
  if (paths.some((path) => !/^[A-Za-z0-9._/-]+$/.test(path) || path.split('/').includes('..') || !/\.(?:spec|test)\.ts$/.test(path))) {
    return null;
  }
  return parts;
}

export function parseFileWrites(message: string): Array<{ path: string; content: string }> | null {
  const lines = message.split('\n');
  if (lines.some((line) => line.startsWith('FILE_WRITE_BEGIN') && !/^FILE_WRITE_BEGIN\s+\S+\s*$/.test(line))) return null;
  const writes: Array<{ path: string; content: string }> = [];
  let index = 0;
  while (index < lines.length) {
    const match = /^FILE_WRITE_BEGIN\s+(\S+)\s*$/.exec(lines[index] ?? '');
    if (!match) {
      index += 1;
      continue;
    }
    const end = lines.findIndex((line, lineIndex) => lineIndex > index && line.trim() === 'FILE_WRITE_END');
    if (end < 0) return null;
    writes.push({ path: match[1]!, content: lines.slice(index + 1, end).join('\n') });
    index = end + 1;
  }
  return writes;
}

export function specificationIsComplete(message: string): boolean {
  const body = parseMarkedBlock(message, 'SPEC_BEGIN', 'SPEC_END');
  if (!body) return false;
  // Заголовки без содержимого не дают проверяемого задания.
  const sections = new Map<string, boolean>();
  let heading = '';
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      if (sections.has(line)) return false;
      heading = line;
      sections.set(line, false);
    } else if (line && heading) {
      sections.set(heading, true);
    }
  }
  return SPEC_HEADINGS.every((name) => sections.get(name) === true);
}

export function domainModelIsComplete(message: string): boolean {
  const body = parseMarkedBlock(message, 'DOMAIN_BEGIN', 'DOMAIN_END');
  if (!body) return false;
  return /^Entity:\s+\S+/m.test(body) && /^Invariant:\s+\S+/m.test(body);
}

export function parseGrill(message: string): { kind: 'closed' } | { kind: 'question'; question: string } | null {
  const result = parseCursorStageResult(message);
  if (!result) return null;
  const questions = message.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('QUESTION:'));
  if (result.status === 'NEEDS_INPUT') {
    if (questions.length !== 1) return null;
    const question = questions[0]!.slice('QUESTION:'.length).trim();
    if (!question || question.length > 500) return null;
    return { kind: 'question', question };
  }
  if (result.status === 'COMPLETE' && questions.length === 0 && message.split('\n').some((line) => line.trim() === 'GRILL: CLOSED')) {
    return { kind: 'closed' };
  }
  return null;
}
