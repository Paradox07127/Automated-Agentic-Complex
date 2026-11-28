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

const uncommented = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const escaped = (op: string) => op.replace(/[.]/g, '\\.');

/** Ops no source sends: a send is the op as the first argument of request / call / capture, or the second of
 *  helperResult / helperReply; a table or set that only names the op is not one. */
export function unsent(ops: string[], sources: string[]): string[] {
  const code = sources.map(uncommented);
  return ops.filter((op) => !code.some((text) =>
    new RegExp(`\\b(?:request|call|capture)\\(\\s*'${escaped(op)}'|\\bhelper(?:Result|Reply)\\(\\s*\\w+,\\s*'${escaped(op)}'`).test(text)));
}

test('the shell sends every C12 op the contract lists', () => {
  const sources = files(SRC).map((f) => readFileSync(f, 'utf8'));
  assert.deepEqual(unsent(Object.keys(spec.ops), sources), []);
});

test('an op no source names is reported', () => {
  assert.deepEqual(unsent(['apps.running', 'apps.installed'], ["call('apps.running', {})"]), ['apps.installed']);
  // Naming it in a table, a set or a comment is not sending it.
  assert.deepEqual(unsent(['ax.window_tree'], ["const T = { bit: ['ax.window_tree'] }; // request('ax.window_tree')"]), ['ax.window_tree']);
  assert.deepEqual(unsent(['ocr.recognize'], ["await this.capture('ocr.recognize', { window_id })"]), []);
});
