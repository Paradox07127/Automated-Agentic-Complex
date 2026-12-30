import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { type Report, signatureOf } from '../src/common/report.ts';
import { detail, groups, ofReleases, type Row } from '../../../tools/report-server/reports.ts';

const REPORT: Report = { schema: 1, build: '9.9.8-20270105.1+0000000', os: 'mac 27.3', component: 'shell', code: 'shell_exception', cause: 'internal',
  errors: [{ type: 'TypeError', at: [] }], count: '1' };

test('one line that fails in two builds is one group, with its source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'symbols-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows: Row[] = [];
  for (const [i, before] of ['', 'const more = 1;\nconsole.log(more);\n'].entries()) {
    const version = `9.9.${i}-20270105.1`, out = join(dir, version, 'mac');
    mkdirSync(out, { recursive: true });
    const source = `${before}export function pick(o: { a?: { b: number } }) {\n  return o.a!.b;\n}\npick({});\n`;
    const { outputFiles } = await build({ stdin: { contents: source, loader: 'ts', sourcefile: 'src/main/pick.ts' }, bundle: true, minify: true, write: false,
      banner: { js: `/* ${'the bundler\'s own code '.repeat(i + 1)}*/` }, sourcemap: 'external', outfile: join(out, 'main.mjs') });
    writeFileSync(join(out, 'main.mjs.map'), outputFiles.find((f) => f.path.endsWith('.map'))!.text);
    const lines = outputFiles.find((f) => f.path.endsWith('.mjs'))!.text.split('\n'), line = lines.findIndex((l) => l.includes('.a.b'));
    const report: Report = { ...REPORT, build: `${version}+0000000`, errors: [{ type: 'TypeError', at: [`main.mjs:1:${20 + i}`, `main.mjs:${line + 1}:${lines[line]!.indexOf('.a.b') + 4}`] }] };
    for (const day of ['2027-01-06', '2027-01-07']) rows.push({ day, signature: signatureOf(report), n: 2 + i, body: JSON.stringify(report) });
  }
  const found = groups(rows, dir);
  assert.deepEqual(found.map((g) => [g.reports, g.since, g.last, g.builds.length]), [[10, '2027-01-06', '2027-01-07', 2]]);
  assert.match(found[0]!.title, /src\/main\/pick\.ts:4/);
  assert.match(detail(found[0]!), /src\/main\/pick\.ts:4:\d+[\s\S]*> +4   return o\.a!\.b;/);
});

test('one failure on many machines tells whether the memory or the program is at fault', () => {
  const base: Report = { ...REPORT, component: 'agentd', code: 'engine_failed', operation: 'engine motion', cause: 'crashed', errors: [], exit: 'SIGKILL',
    machine: { cpu: 'apple m1', gpu: 'apple', ram: 8 }, engine: { version: '1.2', model: 'ardy', device: 'mps' }, up: '1-10' };
  const memories: Report['memory'][] = [{ free: '0-5', app: '50+', held: '50+', rising: false }, { free: '0-5', app: '50+', held: '25-50', rising: true },
    { free: '0-5', app: '0-10', held: '0-10' }, { free: '40+', app: '0-10', held: '0-10' }, undefined];
  const reports = [...memories.map((memory) => ({ ...base, memory })), { ...base, cause: 'gpu_out_of_memory' }];
  const found = groups(reports.map((r, id) => ({ day: '2027-01-06', signature: signatureOf(r), n: 1, id, body: JSON.stringify(r) })), '/nowhere');
  assert.deepEqual(found.map((g) => g.memory), [{
    'full with what the failed part had loaded: too large for this machine': 1, 'full, and the failed part kept growing: likely our leak': 1, 'full of other programs': 1,
    'had room: a fault of the program': 1, 'not known': 1, 'ran out, as the program itself says': 1 }]);
  assert.match(detail(found[0]!), /machines: 6 × mac 27\.3, apple m1, 8 GB\nengines: 6 × motion 1\.2 ardy mps\nran: 6 × 1-10 min/);
});

test('a report without symbols keeps its bare place', () => {
  const report = { ...REPORT, errors: [{ type: 'SIGSEGV', at: ['outside', 'AgenticComplexMetalAvatar+0x1a2b'] }] };
  const [g] = groups([{ day: '2027-01-06', signature: 's', n: 1, body: JSON.stringify(report) }], '/nowhere');
  assert.ok(g!.title.includes('AgenticComplexMetalAvatar+0x1a2b'));
});

test('two failures without a source stay two, and a build is counted alone', () => {
  const row = (more: Partial<Report>, day = '2027-01-06'): Row => { const r = { ...REPORT, ...more }; return { day, signature: signatureOf(r), n: 1, body: JSON.stringify(r) }; };
  const crash = (at: string) => row({ errors: [{ type: 'SIGSEGV', at: [at] }] });
  assert.equal(groups([crash('ac-helper+0x1234'), crash('ac-helper+0x8888')], '/nowhere').length, 2);
  assert.equal(groups([row({ exit: 1 }), row({ exit: 100 })], '/nowhere').length, 2);
  const other = row({ build: '9.9.9-20270105.1+0000000' });
  assert.deepEqual(groups([row({}), other, { ...other, day: '2027-01-07' }], '/nowhere', '9.9.8').map((g) => [g.reports, g.builds]), [[1, [REPORT.build]]]);
});

test('the reports of a build that was never released are told apart', () => {
  const row = (build: string): Row => ({ day: '2027-01-06', signature: build, n: 1, body: JSON.stringify({ ...REPORT, build }) });
  const user = row('9.9.8-20270105.1+0000000'), own = row('9.9.8-20270105.12+0000000');
  assert.deepEqual([true, false].map((yes) => [user, own].filter(ofReleases(new Set(['v9.9.8-20270105.1', 'downloads']), yes))), [[user], [own]]);
});
