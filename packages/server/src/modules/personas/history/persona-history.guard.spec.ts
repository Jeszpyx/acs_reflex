import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';

/**
 * История изменений неизменяема (шаг 71, как events — запрет №4 в AGENTS.md):
 * из кода приложения по persona_changes — только INSERT.
 *
 * Обходит все .ts-файлы сервера (кроме *.spec.ts и src/testing/) и ищет
 * update/upsert/delete у модели PersonaChange и сырой UPDATE/DELETE по таблице.
 */
describe('persona-history.guard', () => {
  const SRC_ROOT = path.resolve(import.meta.dir, '..', '..', '..');

  const MODEL_MUTATION = /\.personaChange\.(update\w*|upsert|delete\w*)\b/;
  const RAW_SQL_MUTATION = /\b(UPDATE|DELETE\s+FROM)\s+"?persona_changes"?\b/i;

  async function collectTsFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'testing') continue;
        files.push(...(await collectTsFiles(fullPath)));
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      if (entry.name.endsWith('.spec.ts')) continue;
      files.push(fullPath);
    }
    return files;
  }

  it('persona_changes из кода приложения не изменяется и не удаляется', async () => {
    const files = await collectTsFiles(SRC_ROOT);
    const violations: string[] = [];

    for (const file of files) {
      const relative = path.relative(SRC_ROOT, file);
      const content = await readFile(file, 'utf-8');
      content.split('\n').forEach((line, index) => {
        if (MODEL_MUTATION.test(line) || RAW_SQL_MUTATION.test(line)) {
          violations.push(`${relative}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('регулярка модели ловит update/upsert/delete и не ловит createMany', () => {
    expect(MODEL_MUTATION.test('db.personaChange.update({})')).toBe(true);
    expect(MODEL_MUTATION.test('tx.personaChange.updateMany({})')).toBe(true);
    expect(MODEL_MUTATION.test('db.personaChange.upsert({})')).toBe(true);
    expect(MODEL_MUTATION.test('db.personaChange.deleteMany()')).toBe(true);
    expect(MODEL_MUTATION.test('db.personaChange.createMany({ data })')).toBe(false);
    expect(MODEL_MUTATION.test('db.personaChange.findMany({})')).toBe(false);
  });

  it('регулярка SQL ловит UPDATE и DELETE FROM и не ловит INSERT', () => {
    expect(RAW_SQL_MUTATION.test('UPDATE "persona_changes" SET note_after = NULL')).toBe(true);
    expect(RAW_SQL_MUTATION.test('delete from persona_changes where id = 1')).toBe(true);
    expect(RAW_SQL_MUTATION.test('INSERT INTO "persona_changes" (type) VALUES ($1)')).toBe(false);
  });
});
