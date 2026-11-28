// The plain-object guard is src/common/json.ts's `isObject` and `asObject`; no other file defines its own.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const SRC = new URL('../src/', import.meta.url);
/** The shim runs in the page's world from its source text, so it cannot import json.ts. */
const ALLOWED = new Set(['common/json.ts', 'common/shim.ts']);
const OBJECT = String.raw`typeof\s+(\w+)\s*===\s*'object'\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\1\)`;
/** An arrow or function whose whole body is the guard, returning the boolean or the value-or-null. */
const LOCAL_GUARD = new RegExp(String.raw`(?:\bconst\s+\w+\s*=\s*\(\w+(?::\s*unknown)?\)[^=;{]*=>\s*\(?\s*|\bfunction\s+\w+\s*\(\w+(?::\s*unknown)?\)[^{]*\{\s*return\s+)`
  + OBJECT + String.raw`\s*(?:\)?\s*;|\?\s*\1(?:\s+as\s+[\w<>, ]+)?\s*:\s*null\s*\)?\s*;)`);

test('the guard pattern finds a local guard or coercer and passes other shapes', () => {
  for (const text of [
    `const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);`,
    `const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : null);`,
    `const obj = (v: unknown): Record<string, unknown> | null =>\n  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;`,
    `function plain(x: unknown): x is Fields {\n  return typeof x === 'object' && x !== null && !Array.isArray(x);\n}`,
  ]) assert.match(text, LOCAL_GUARD, text);
  for (const text of [
    `const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});`,
    `const obj = (x: unknown) => (typeof x === 'object' && x !== null ? x as Record<string, unknown> : null);`,
    `const o = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;`,
  ]) assert.doesNotMatch(text, LOCAL_GUARD, text);
});

test('no file under src outside common/json.ts defines its own plain-object guard', () => {
  const found = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !ALLOWED.has(f.split('\\').join('/')))
    .filter((f) => LOCAL_GUARD.test(readFileSync(new URL(f, SRC), 'utf8')))
    .map((f) => `src/${f}`);
  assert.deepEqual(found, []);
});

const INLINE = new RegExp(String.raw`typeof\s+([\w.\[\]'"]+)\s*===\s*'object'\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\1\)`);

test('the inline pattern finds the three-part check on a name or a property path and passes the two-part one', () => {
  assert.match(`const o = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};`, INLINE);
  assert.match(`typeof out.plugins === 'object' && out.plugins !== null && !Array.isArray(out.plugins)`, INLINE);
  assert.doesNotMatch(`typeof x === 'object' && x !== null ? x : {}`, INLINE);
});

test('no file under src outside common/json.ts and common/shim.ts writes the plain-object check inline', () => {
  const found = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !ALLOWED.has(f.split('\\').join('/')))
    .filter((f) => INLINE.test(readFileSync(new URL(f, SRC), 'utf8')))
    .map((f) => `src/${f}`);
  assert.deepEqual(found, []);
});
