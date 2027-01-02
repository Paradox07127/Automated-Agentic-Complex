import assert from 'node:assert/strict';
import { constants } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import helper from '../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { agentdSources } from '../sources.mjs';
import { cpuName, driverName, gpuName, isReport, osName, REPORT_BYTES, type Report, reportOf, signatureOf, type Vocabulary } from '../src/common/report.ts';
import { codeFault, faultOf, nativeErrno, Refusal } from '../../../protocol/errors/fault.ts';

const sources = agentdSources(fileURLToPath(new URL('../../..', import.meta.url)));
const WORDS: Vocabulary = { files: new Set(sources.files), types: new Set(sources.types), routes: new Set(sources.routes),
  scripts: new Set(['assets/main-Ab12.js', 'assets/panels~CameraRoot-BTx.js']), errnos: new Set(Object.keys(constants.errno)), models: new Set(sources.models) };
const ON = { os: 'mac 27.3', machine: { cpu: 'apple m3 pro', gpu: 'apple', ram: 36 } };
const AROUND = { reading: { free: 0.04, app: 0.31, held: 0.26, rising: true }, woke: true };
const BUILD = '0.3.4-20270105.35425+c1bba32e90';
const report = (line: Record<string, unknown>, count = 1) => reportOf({ build: BUILD, ...line }, ON, count, WORDS, AROUND);

/** Lines as the writers leave them, each with the user's words where its writer puts some. */
const lines = (who: string): Record<string, unknown>[] => [
  { t: '2027-01-05T10:00:00Z', component: 'agentd', code: 'internal_error', message: `GET /state: KeyError: '${who}'`, detail: `/Users/${who}/x.py:1`, req: 'GET /state',
    turn_id: who, trace_id: who, cause: 'internal', errors: [{ type: 'KeyError', at: ['daemon/line.py:120:9'], text: who }], errno: 'ENOENT', count: 3 },
  { component: 'agentd', code: 'internal_error', message: who, cause: 'internal',
    errors: [{ type: 'TypeError', at: ['character_agent/harness/pi_runner.mjs:306:26', `${who}.mjs:1:1`] }] },
  { component: 'agentd', code: 'store_copy_failed', message: who, cause: 'file_locked', errno: 'SQLITE_BUSY',
    errors: [{ type: `${who}.Error`, at: [`/Users/${who}/a.py:1:2`, `${who}.py:3:4`, 'infra/store_copy.py:70:13'] }] },
  { component: 'agentd', code: 'engine_failed', message: who, req: 'engine gsv.cpp', stage: 'crash_loop', cause: 'crashed', exit: -11,
    engine: { version: '1.1.0', model: `imported-${who}`, device: 'gpu', path: who }, pid: 4242, up: 700 },
  { component: 'agentd', code: 'engine_failed', message: who, req: 'engine motion', stage: 'running', cause: 'gpu_out_of_memory',
    engine: { version: '1.2', model: 'ardy', device: 'mps' }, errors: [{ type: 'RuntimeError', at: ['services/motion/server.py:220:0', `services/motion/${who}.py:1:0`] }] },
  { component: 'page', code: 'page_exception', message: who, detail: `at ${who}`, cause: 'internal',
    errors: [{ type: 'TypeError', at: ['assets/main-Ab12.js:1:4242', 'assets/panels~CameraRoot-BTx.js:3:9', `assets/${who}.js:1:1`] }] },
  { component: 'host', code: 'host_exit', message: who, exit: 'SIGSEGV', cause: 'crashed',
    errors: [{ type: 'SIGSEGV', at: ['AgenticComplexMetalAvatar+0x1a2b', `${who}+0x10`] }] },
  { component: 'bridge', code: 'op_failed', message: who, req: 'files.read', cause: 'internal', errors: [{ type: 'TypeError', at: ['main.mjs:10:5'] }] },
];

test('the words of two users make the same report, byte for byte', () => {
  const [one, two] = ['jane', '林 小雨 sk-live-1'].map((who) => lines(who).map((line) => JSON.stringify(report(line))));
  assert.deepEqual(one, two);
  assert.ok(one!.every((text) => text !== 'null' && isReport(JSON.parse(text))));
});

test('an error of the built-in engine\'s script is reported with its place', () => {
  assert.deepEqual(report(lines('jane')[1]!)!.errors, [{ type: 'TypeError', at: ['character_agent/harness/pi_runner.mjs:306:26', 'outside'] }]);
});

test('no value of a line reaches the report unless a table has it', () => {
  const POISON = 'Secret-plan';
  for (const line of lines('jane')) {
    for (const key of [...Object.keys(line), 'build', 'schema', 'os', 'machine', 'memory', 'engine', 'up', 'pid', 'woke', 'stage', 'extra']) {
      for (const value of [POISON, [POISON], { type: POISON, [POISON]: 1 }, [{ type: POISON, at: [POISON, `${POISON}:1:2`, `${POISON}+0x1`, [POISON]] }]]) {
        const text = JSON.stringify(report({ ...line, [key]: value }));
        assert.ok(!text.includes(POISON), `${key}: ${text}`);
      }
    }
  }
});

test('a failed model tells its version, what it ran on and how full the memory was; a file of the user is `custom`', () => {
  const [, , , imported, own] = lines('jane').map((line) => report(line));
  assert.deepEqual([imported!.engine, imported!.up, own!.engine], [{ version: '1.1.0', model: 'custom', device: 'gpu' }, '10-60', { version: '1.2', model: 'ardy', device: 'mps' }]);
  assert.deepEqual([own!.memory, own!.machine, own!.woke], [{ free: '0-5', app: '25-50', held: '25-50', rising: true }, ON.machine, true]);
  assert.deepEqual(own!.errors[0]!.at, ['services/motion/server.py:220:0', 'outside']);
});

test('a failure of the program alone tells nothing of the machine', () => {
  const r = report(lines('jane')[0]!)!;
  assert.deepEqual([r.machine, r.memory, r.engine, r.up, r.woke], [undefined, undefined, undefined, undefined, undefined]);
});

test('the parts of a machine are named by their models and versions only', () => {
  assert.deepEqual(['Apple M5 Max', 'Intel64 Family 6 Model 183 Stepping 1, GenuineIntel', 'AMD64 Family 25 Model 97 Stepping 2, AuthenticAMD', 'Jane’s CPU'].map(cpuName),
    ['apple m5 max', 'intel 6-183', 'amd 25-97', null]);
  assert.deepEqual([gpuName(0x10de, 0x2684), gpuName(0x106b, 0), gpuName(0x1002, 'jane'), gpuName(7, 0x2684)], ['nvidia 2684', 'apple', 'amd', 'other']);
  assert.deepEqual([driverName('32.0.15.6094'), driverName('jane 1.2'), driverName(undefined)], ['32.0.15.6094', null, null]);
});

test('the receiver takes no field or value outside a machine, a reading and an engine', () => {
  const good = report(lines('jane')[4]!)!;
  assert.ok(isReport(good));
  for (const bad of [{ machine: { ...ON.machine, serial: 'C02' } }, { machine: { cpu: 'jane' } }, { machine: { ram: 36.4 } }, { memory: { free: '4' } }, { engine: { model: 'a b' } },
    { engine: { device: 'jane' } }, { up: 'long' }, { woke: false }, { engine: 'ardy' }]) assert.ok(!isReport({ ...good, ...bad }), JSON.stringify(bad));
});

test('the receiver takes a failure of every operation of the helper', () => {
  for (const req of Object.keys(helper.ops)) {
    const r = report({ component: 'helper', code: 'helper_exit', req, cause: 'internal' });
    assert.ok(r !== null && isReport(r), req);
  }
});

test('a place keeps nothing that stands around a known name', () => {
  const at = ['daemon/line.py:1:2 jane', 'x\ndaemon/line.py:1:2', '../daemon/line.py:1:2', 'daemon/line.py:1', 'daemon/line.py:99999999:1', 'AgenticComplexMetalAvatar+0xjane'];
  assert.deepEqual(report({ component: 'agentd', code: 'internal_error', errors: [{ type: 'KeyError jane', at }] })!.errors,
    [{ type: 'other', at: at.map(() => 'outside') }]);
});

test('what is the user\'s, the network\'s or the account\'s own trouble is not reported', () => {
  const place = [{ type: 'OSError', at: ['daemon/line.py:120:9'] }];
  for (const cause of ['offline', 'service_error', 'bad_input', 'disk_full', 'no_permission', 'refused', 'jane']) {
    assert.equal(report({ component: 'agentd', code: 'internal_error', cause, errors: place }), null, cause);
  }
  assert.equal(report({ component: 'agentd', code: 'auth_expired', errors: place }), null);
  assert.equal(report({ component: 'host', code: 'host_exit', exit: 78, ...codeFault('pack_rejected') }), null);
  assert.equal(report({ component: 'agentd', code: 'internal_error', build: undefined }), null);
  assert.equal(report({ component: 'agentd', code: 'unknown', errors: [{ type: 'ValueError', at: [] }] }), null);
  assert.equal(faultOf(new Refusal('no such file: jane')).cause, 'refused');
});

test('how the system or the user ends a process is not reported, whoever recorded it', () => {
  const exit = (how: number | string) => report({ component: 'agentd', code: 'engine_failed', cause: 'crashed', exit: how });
  for (const how of ['SIGTERM', -15, 1073807364, 3221225786]) assert.equal(exit(how), null, String(how));
  for (const how of ['SIGKILL', -11, 1, 3221225794]) assert.equal(exit(how)!.exit, how);
});

test('the number the system gave a native failure is reported, and two of them are two failures', () => {
  const lost = (text: string) => report({ component: 'host', code: 'part_failed', req: 'draw.graphics', cause: 'gpu_lost', ...nativeErrno(text) })!;
  const reports = ['D3D11 device removed (hr=0x887a0005, reason 0x887a0006)', 'D3D11 device removed (hr=0x887a0005, reason 0x00000000)',
    'Vulkan device lost (VK_ERROR_DEVICE_LOST)', 'jane 0x12345678'].map(lost);
  assert.deepEqual(reports.map((r) => r.errno), ['HR_887A0006', 'HR_887A0005', 'VK_ERROR_DEVICE_LOST', undefined]);
  assert.ok(reports.every(isReport));
  assert.equal(new Set(reports.map(signatureOf)).size, 4);
});

test('a helper that did not answer is reported with the op', () => {
  const r = report({ component: 'helper', code: 'helper_exit', cause: 'timed_out', req: 'ocr.recognize' })!;
  assert.equal(r.operation, 'ocr.recognize');
  assert.ok(isReport(r));
});

test('a code of a process\'s own is reported as its family', () => {
  assert.equal(report({ component: 'agentd', code: 'cli_exit_137' })!.code, 'cli_exit_');
  assert.equal(report({ component: 'agentd', code: 'cli_exit_jane' })!.code, 'cli_exit_');
});

test('the receiver takes only the shape a report has', () => {
  const good = report(lines('jane')[0]!)!;
  assert.ok(isReport(good));
  for (const bad of [{ ...good, note: 'x' }, { ...good, component: 'a b' }, { ...good, errors: [{ type: 'E', at: [], text: 'x' }] },
    { ...good, errors: [{ type: 'E', at: ['/Users/jane/x.py:1:2 x'] }] }, { ...good, exit: 'jane' }, { ...good, count: '3' }, null, [], 'x']) {
    assert.ok(!isReport(bad), JSON.stringify(bad));
  }
  const most = report({ component: 'agentd', code: 'internal_error', errors: Array(9).fill({ type: 'KeyError',
    at: Array(99).fill(`${sources.files.toSorted((a, b) => b.length - a.length)[0]}:999999:9999999`) }) })!;
  assert.ok(isReport(most) && JSON.stringify(most).length < REPORT_BYTES);
});

test('a report names agentd exceptions by what they come from, not by how they are called', () => {
  assert.ok(sources.types.includes('play.landlord.CannotBeat'));
  assert.ok(!sources.types.includes('play.maaend.MaaEnd'));
});

test('one failure has one signature whatever its count', () => {
  const [line] = lines('jane');
  const signature = (r: Report | null) => signatureOf(r!);
  assert.equal(signature(report(line!, 1)), signature(report(line!, 500)));
  assert.notEqual(signature(report(line!)), signature(report({ ...line!, errors: [{ type: 'KeyError', at: ['daemon/line.py:121:9'] }] })));
});

test('a system is named by its kind and version numbers', () => {
  assert.deepEqual([osName('mac', '27.3.0'), osName('windows', '10.0.26100'), osName('windows', '10 jane')], ['mac 27.3', 'windows 10.26100', null]);
});
