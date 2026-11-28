// Every C12 op in protocol/C12-platform-helper/ops.json is one the shell sends: both helpers implement each op, so an
// op nothing sends is code kept alive in two languages for no caller.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

/** Optional params the shell never sends that the contract keeps: the replays' test seams and a helper-internal one. */
const UNSENT_PARAMS_KEPT = [
  'mic.start transcribe', // the replay records the synthetic tone with no recognizer
  'capture.window max_bytes', // the Windows control.observe passes it to its own capture
  'ax.window_text max_nodes', 'ax.window_text max_scalars', // the mac replay pages a short window over cursors
  'control.observe max_elements', 'control.observe max_text_scalars', // the mac replay bounds its test window's walk
  'ocr.recognize image', // the replays run OCR on a given image, with no window captured
];

/** `op param` for each optional param that no source naming the op, nor a module it imports, has as an object key
 *  (`param: value` or shorthand after `{` or `,`; `param: number` is a typed argument). `sources` maps path to text. */
export function unsentParams(ops: Record<string, object>, sources: Map<string, string>): string[] {
  const code = new Map([...sources].map(([path, text]) => [path, uncommented(text)]));
  const imported = (path: string) => [...code.get(path)!.matchAll(/\bfrom\s+'(\.[^']+)'/g)].map((m) => resolve(dirname(path), m[1]));
  return Object.entries(ops).flatMap(([op, o]) => {
    const naming = [...code.keys()].filter((path) => code.get(path)!.includes(`'${op}'`));
    const texts = [...new Set(naming.flatMap((path) => [path, ...imported(path)]))].map((path) => code.get(path) ?? '');
    const keyed = (key: string) => new RegExp(`[{,]\\s*${key}\\s*(?:[,}]|:(?!\\s*(?:number|string|boolean|unknown)\\b))`);
    return Object.keys((o as { params_optional?: object }).params_optional ?? {}).filter((key) => !texts.some((text) => keyed(key).test(text)))
      .map((key) => `${op} ${key}`);
  });
}

test('the shell sends every C12 op the contract lists', () => {
  const sources = files(SRC).map((f) => readFileSync(f, 'utf8'));
  assert.deepEqual(unsent(Object.keys(spec.ops), sources), []);
});

test('the shell sends every optional C12 param the contract lists, but for the kept test seams', () => {
  const sources = new Map(files(SRC).map((f) => [f, readFileSync(f, 'utf8')]));
  assert.deepEqual(unsentParams(spec.ops, sources).sort(), [...UNSENT_PARAMS_KEPT].sort());
});

test('an optional param no source sends is reported', () => {
  const ops = { 'windows.list': { params_optional: { pid: 'int+', limit: 'int+' } } };
  assert.deepEqual(unsentParams(ops, new Map([['/s/a.ts', "request('windows.list', { pid })"]])), ['windows.list limit']);
  // A key built in an imported module counts; one in a comment, a property read or a typed argument does not.
  const sources = new Map([['/s/a.ts', "import { p } from './b.ts';\nrequest('windows.list', p()); // limit: 1"],
    ['/s/b.ts', 'export const p = (raw: string, limit: number) => ({ pid: 1, n: o.limit });']]);
  assert.deepEqual(unsentParams(ops, sources), ['windows.list limit']);
});

test('an op no source names is reported', () => {
  assert.deepEqual(unsent(['apps.running', 'apps.installed'], ["call('apps.running', {})"]), ['apps.installed']);
  // Naming it in a table, a set or a comment is not sending it.
  assert.deepEqual(unsent(['ax.window_tree'], ["const T = { bit: ['ax.window_tree'] }; // request('ax.window_tree')"]), ['ax.window_tree']);
  assert.deepEqual(unsent(['ocr.recognize'], ["await this.capture('ocr.recognize', { window_id })"]), []);
});
