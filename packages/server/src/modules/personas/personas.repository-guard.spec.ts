import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';

/**
 * Проверяет правило AGENTS.md: «Мягко удалённые персоны (deletedAt)
 * фильтруются только в репозитории. Прямой prisma.persona.findMany вне
 * репозитория — ошибка ревью.»
 *
 * Обходит все .ts-файлы сервера (кроме *.spec.ts и src/testing/) и ищет
 * прямые обращения к модели Persona и сырой SQL по таблице personas —
 * вне personas.repository.ts это запрещено.
 */
describe('personas.repository-guard', () => {
  const SRC_ROOT = path.resolve(import.meta.dir, '..', '..');
  const ALLOWED_FILE = path.join('modules', 'personas', 'personas.repository.ts');

  // Не должен цеплять personaCard/personaPlate и т. п. — только саму модель persona.
  const MODEL_ACCESS = /\.persona\.(find\w*|count\w*|aggregate|groupBy|create\w*|update\w*|upsert|delete\w*)\b/;
  const RAW_SQL = /\b(FROM|JOIN|UPDATE|INTO)\s+"?personas"?\b/i;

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

  it('модель persona доступна только из personas.repository.ts', async () => {
    const files = await collectTsFiles(SRC_ROOT);
    const violations: string[] = [];

    for (const file of files) {
      const relative = path.relative(SRC_ROOT, file);
      if (relative === ALLOWED_FILE) continue;

      const content = await readFile(file, 'utf-8');
      const lines = content.split('\n');
      lines.forEach((line, index) => {
        if (MODEL_ACCESS.test(line) || RAW_SQL.test(line)) {
          violations.push(`${relative}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('регулярка обращения к модели не цепляет personaCard/personaPlate', () => {
    expect(MODEL_ACCESS.test('db.personaCard.findMany()')).toBe(false);
    expect(MODEL_ACCESS.test('db.personaPlate.create({})')).toBe(false);
    expect(MODEL_ACCESS.test('db.persona.findMany()')).toBe(true);
    expect(MODEL_ACCESS.test('db.persona.update({})')).toBe(true);
  });
});
