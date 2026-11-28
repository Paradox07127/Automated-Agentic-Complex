// The shell's modules import each other without a load-time cycle (tools/qa/import_cycles.mjs).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
