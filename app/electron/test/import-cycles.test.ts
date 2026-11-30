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

/** cycles() of a tree of {relative path: text}. */
function cyclesOf(tree: Record<string, string>): string[][] {
  const dir = mkdtempSync(join(tmpdir(), 'cycles-'));
  try {
    for (const [name, text] of Object.entries(tree)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return cycles(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an import is an edge however it is spelled and whatever statement comes before it', () => {
  for (const a of [
    "import'./b.ts';\n",
    "import{b}from'./b.ts';\nexport const a = b;\n",
    "export type T = string\nimport { b } from './b.ts'\nexport const a = b\n",
    "export type { T } from './t.ts'\nexport type { U }\nimport { b } from './b.ts'\n",
    "const re = /\\/*/;\nconst q = /['\"]/;\nimport { b } from './b.ts';\nexport const a = [re, q, b];\n",
    "import { b } from './b.js';\nexport const a = b;\n",
    "import { b } from './b';\nexport const a = b;\n",
  ]) {
    assert.deepEqual(cyclesOf({ 'a.ts': a, 'b.ts': "import { a } from './a.ts';\nexport const b = 1;\n", 't.ts': 'export type T = 1;\n' }),
      [['a.ts', 'b.ts']], a);
  }
  assert.deepEqual(cyclesOf({ 'a.ts': "import { b } from './b/index.mts';\n", 'b/index.mts': "import { a } from '../a.ts';\n" }),
    [['a.ts', 'b/index.mts']]);
  assert.deepEqual(cyclesOf({ 'a.ts': "import { b } from './b.cjs';\n", 'b.cts': "import { a } from './a.ts';\n" }), [['a.ts', 'b.cts']]);
});

test('import text inside a string or template is no edge, and declaration files are no modules', () => {
  assert.deepEqual(cyclesOf({
    'a.ts': "export const s = \"import { b } from './b.ts'\";\nexport const t = `export * from './b.ts'`;\n",
    'b.ts': "import { s } from './a.ts';\nexport const b = s;\n",
    'c.d.mts': "import { d } from './d.d.mts';\n", 'd.d.mts': "import { c } from './c.d.mts';\n",
  }), []);
});

test('an eager glob with a template pattern is an edge; a glob the graph cannot expand throws', () => {
  assert.deepEqual(cyclesOf({ 'host.ts': 'export const all = import.meta.glob(`./p/*.ts`, { eager: true });\n',
    'p/x.ts': "import { all } from '../host.ts';\n" }), [['host.ts', 'p/x.ts']]);
  for (const glob of ["import.meta.glob('./p/[x].ts', { eager: true })", "import.meta.glob('./*.ts', { eager: true, query: '?raw' })",
    "import.meta.glob('./*.ts', { eager: true, base: './p' })"]) {
    assert.throws(() => cyclesOf({ 'host.ts': `export const all = ${glob};\n`, 'p/x.ts': 'export const x = 1;\n' }),
      /unsupported import\.meta\.glob/, glob);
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
