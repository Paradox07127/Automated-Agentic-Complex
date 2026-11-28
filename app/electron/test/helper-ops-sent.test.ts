// Every C12 op in protocol/C12-platform-helper/ops.json is one the shell sends: both helpers implement each op, so an
// op nothing sends is code kept alive in two languages for no caller.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import spec from '../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };

const SRC = resolve(import.meta.dirname, '../src');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.m?ts$/.test(e.name) ? [join(dir, e.name)] : []);
}

export function unsent(ops: string[], sources: string[]): string[] {
  return ops.filter((op) => !sources.some((text) => text.includes(`'${op}'`)));
}

test('the shell sends every C12 op the contract lists', () => {
  const sources = files(SRC).map((f) => readFileSync(f, 'utf8'));
  assert.deepEqual(unsent(Object.keys(spec.ops), sources), []);
});

test('an op no source names is reported', () => {
  assert.deepEqual(unsent(['apps.running', 'apps.installed'], ["call('apps.running', {})"]), ['apps.installed']);
});
