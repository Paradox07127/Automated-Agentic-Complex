// The shell's modules import each other without a load-time cycle (tools/qa/import_cycles.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { cycles } from '../../../tools/qa/import_cycles.mjs';

test('src has no load-time import cycle', () => {
  assert.deepEqual(cycles(resolve(import.meta.dirname, '../src')), []);
});

test('a static cycle is found; type-only and dynamic imports are not edges', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cycles-'));
  try {
    writeFileSync(join(dir, 'a.ts'), "import { b } from './b.ts';\nexport const a = 1;\n");
    writeFileSync(join(dir, 'b.ts'), "import { a } from './a.ts';\nexport const b = a;\n");
    writeFileSync(join(dir, 'c.ts'), "import type { D } from './d.ts';\nexport const c = () => import('./d.ts');\n");
    writeFileSync(join(dir, 'd.ts'), "import { c } from './c.ts';\nexport type D = typeof c;\n");
    assert.deepEqual(cycles(dir), [['a.ts', 'b.ts']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an eager glob is an edge to each file it matches, and a /* in a string hides no import', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cycles-'));
  try {
    mkdirSync(join(dir, 'p'));
    writeFileSync(join(dir, 'host.ts'), "export const all = import.meta.glob<Record<string, unknown>>(\n  './p/*.ts',\n  { eager: true },\n);\n");
    writeFileSync(join(dir, 'p', 'x.ts'), "import { all } from '../host.ts';\nexport const x = all;\n");
    writeFileSync(join(dir, 'p', 'y.ts'), "export const lazy = import.meta.glob('../host.ts');\n");
    writeFileSync(join(dir, 's.ts'), "const g = '../pages/*/route.ts';\nimport { t } from './t.ts';\nexport const s = [g, t];\n");
    writeFileSync(join(dir, 't.ts'), "import { s } from './s.ts'; /* a comment */\nexport const t = () => s;\n");
    assert.deepEqual(cycles(dir).sort(), [['host.ts', 'p/x.ts'], ['s.ts', 't.ts']].sort());
    writeFileSync(join(dir, 'p', 'y.ts'), "export const all = import.meta.glob('/src/*.ts', { eager: true });\n");
    assert.throws(() => cycles(dir), /unsupported import\.meta\.glob pattern \/src/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
