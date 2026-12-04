// 诊断's 日志 tab log reads: each source's line format, and `logs.read` over files in a scratch support dir
// (tails, increments, a rotated file, the caps and the refused requests).
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { type LogLine, parseLog, type RawLine } from '../src/common/log-line.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { logsOps, MAX_ERROR_RECORDS, MAX_LINES } from '../src/main/ops/logs.ts';

const rows = (...lines: string[]): RawLine[] => {
  let off = 0;
  return lines.map((text) => {
    const r = { off, text };
    off += Buffer.byteLength(text) + 1;
    return r;
  });
};
const brief = (l: LogLine[]) => l.map((x) => [x.level, x.text, x.more.length]);

test('agentd lines: ISO and pid stripped, a traceback with its frames and exception is one error line', () => {
  const input = rows(
    '2026-11-22T14:05:00.000+08:00 pid=7 agentd: ritual settle failed: TimeoutError',
    '2026-11-22T14:05:00.001+08:00 pid=7 Traceback (most recent call last):',
    '2026-11-22T14:05:00.001+08:00 pid=7   File "daemon/turns.py", line 671, in _settle_ritual',
    '2026-11-22T14:05:00.001+08:00 pid=7     self.ritual.settle(timeout=5)',
    '2026-11-22T14:05:00.002+08:00 pid=7 TimeoutError',
    'agentd listening on 127.0.0.1:48800',
    '2026-11-22T14:05:01.000+08:00 pid=7 agentd: ritual will retry at 14:10',
    '2026-11-22T14:05:02.000+08:00 pid=7 DEBUG feed seq=4',
  );
  const got = parseLog('agentd', input, null);
  assert.deepEqual(brief(got), [
    ['err', 'agentd: ritual settle failed: TimeoutError', 0],
    ['err', 'Traceback (most recent call last):', 3],
    ['info', 'agentd listening on 127.0.0.1:48800', 0],
    ['warn', 'agentd: ritual will retry at 14:10', 0],
    ['dbg', 'DEBUG feed seq=4', 0],
  ]);
  assert.equal(got[0]!.at, Date.parse('2026-11-22T14:05:00.000+08:00'));
  // A line without its own time carries the one before it.
  assert.equal(got[2]!.at, Date.parse('2026-11-22T14:05:00.002+08:00'));
  assert.equal(got[2]!.off, input[5]!.off);
});

test('companion lines take the diagnostics error words; a retry is a warning', () => {
  const got = parseLog('companion', rows(
    '2026-11-22T13:25:09.302+08:00 pid=3 supervisor: STATUS tunnel=backoff(5)',
    '2026-11-22T14:26:00.000+08:00 pid=3 helper: hello timed out after 5s; retrying',
    '2026-11-22T13:40:12.301+08:00 pid=3 permissions: automation not granted',
    '2026-11-22T13:25:02.410+08:00 pid=3 supervisor: STATUS agentd=running',
  ), null);
  assert.deepEqual(got.map((l) => l.level), ['err', 'warn', 'warn', 'info']);
});

test('avatar NSLog lines: local time, a JSON block folds under its line, frame-rate samples are debug', () => {
  const got = parseLog('avatar', rows(
    '2026-11-21 10:50:20.770 AgenticComplexMetalAvatar[3837:124819335] AAC_HOSTLINK fps=30',
    '2026-11-21 10:50:21.000 AgenticComplexMetalAvatar[3837:124819335] AAC_HOSTLINK frame budget exceeded p95=24.1ms',
    '2026-11-21 10:50:22.000 AgenticComplexMetalAvatar[3837:124819335] AAC_HOSTLINK pipeline',
    '{',
    '  "window_state_mask" : 31',
    '}',
    '2026-11-21 10:50:35.385 AgenticComplexMetalAvatar[3837:124818739] AAC_HOSTLINK load failed reason=missing',
  ), null);
  assert.deepEqual(brief(got), [
    ['dbg', 'AAC_HOSTLINK fps=30', 0],
    ['warn', 'AAC_HOSTLINK frame budget exceeded p95=24.1ms', 0],
    ['info', 'AAC_HOSTLINK pipeline', 3],
    ['err', 'AAC_HOSTLINK load failed reason=missing', 0],
  ]);
  assert.equal(got[0]!.at, new Date(2026, 10, 21, 10, 50, 20, 770).getTime());
});

test('ui.log rows: fragment and message, the stack as continuation lines, info rows as info', () => {
  const got = parseLog('ui', rows(
    '2026-11-22T06:02:31.880Z\tmain\t#/memory\tTypeError: Cannot read properties of undefined\tat FactList (memory/FactList.tsx:58:21)\\nat renderWithHooks',
    '2026-11-20T00:46:17.607Z\tstack\t#/ring\tinfo: mounted ring #/ring\t',
  ), null);
  assert.deepEqual(brief(got), [['err', '#/memory · TypeError: Cannot read properties of undefined', 2], ['info', '#/ring · info: mounted ring #/ring', 0]]);
  assert.equal(got[0]!.at, Date.parse('2026-11-22T06:02:31.880Z'));
});

test('gsv_server and text sidecar lines carry no time or level: info, error and failure markers err, warnings warn', () => {
  const server = parseLog('voice', rows(
    '[gsv_server] loading default voice from /x/voice-base (device=gpu:0)...',
    'ggml_metal_library_init: using embedded metal library',
    '[tts-stream 3909e9a1-13] voice=v segs=1 phones=9 | g2p 16 prep 0 bert 5 ar 165 synth 297 | total 500 ms',
    '[http] POST /tts -> 200',
    '[tts-stream 3909e9a1-14] error: out of memory while streaming (after 12 ms)',
    '[gsv_server] warning: text sidecar not reachable at 127.0.0.1:9882',
    '             start it with: python tools/text_sidecar.py --port 9882',
    '[gsv_server] listen failed on 127.0.0.1:9880 (port in use?)',
    '[gsv_server] CRASH code=0xc0000005 addr=0000 -> logs\\crash.dmp',
    '[gsv_server] worker exception: bad_alloc',
  ), null);
  assert.deepEqual(brief(server), [
    ['info', '[gsv_server] loading default voice from /x/voice-base (device=gpu:0)...', 0],
    ['info', 'ggml_metal_library_init: using embedded metal library', 0],
    ['info', '[tts-stream 3909e9a1-13] voice=v segs=1 phones=9 | g2p 16 prep 0 bert 5 ar 165 synth 297 | total 500 ms', 0],
    ['info', '[http] POST /tts -> 200', 0],
    ['err', '[tts-stream 3909e9a1-14] error: out of memory while streaming (after 12 ms)', 0],
    ['warn', '[gsv_server] warning: text sidecar not reachable at 127.0.0.1:9882', 1],
    ['err', '[gsv_server] listen failed on 127.0.0.1:9880 (port in use?)', 0],
    ['err', '[gsv_server] CRASH code=0xc0000005 addr=0000 -> logs\\crash.dmp', 0],
    ['err', '[gsv_server] worker exception: bad_alloc', 0],
  ]);
  assert.ok(server.every((l) => l.at === null), 'no line has a time of its own');
  const sidecar = parseLog('voiceText', rows(
    '[sidecar] listening on http://127.0.0.1:56174 (warming zh frontend in background)',
    '/x/site-packages/jieba/__init__.py:44: SyntaxWarning: invalid escape sequence \'\\.\'',
    '  re_han_default = re.compile("([\\u4E00-\\u9FD5a-zA-Z0-9+#&\\._%\\-]+)", re.U)',
    '[sidecar] "POST /g2p HTTP/1.1" 200 -',
    '[sidecar] WARNING: GSV_G2PW_MODEL is not set; looking for the default G2PWModel directory',
    '[sidecar] ERROR: /x/g2pw does not contain g2pW.onnx',
    'Traceback (most recent call last):',
    '  File "text_sidecar.py", line 90, in warm',
    'OSError: g2pW.onnx',
  ), 1000);
  assert.deepEqual(brief(sidecar), [
    ['info', '[sidecar] listening on http://127.0.0.1:56174 (warming zh frontend in background)', 0],
    ['info', '/x/site-packages/jieba/__init__.py:44: SyntaxWarning: invalid escape sequence \'\\.\'', 1],
    ['info', '[sidecar] "POST /g2p HTTP/1.1" 200 -', 0],
    ['warn', '[sidecar] WARNING: GSV_G2PW_MODEL is not set; looking for the default G2PWModel directory', 0],
    ['err', '[sidecar] ERROR: /x/g2pw does not contain g2pW.onnx', 0],
    ['err', 'Traceback (most recent call last):', 2],
  ]);
  assert.ok(sidecar.every((l) => l.at === 1000), 'an increment\'s lines take the read\'s time');
});

test('motion.jsonl rows are debug lines at their at_ms; a line naming a turn carries it', () => {
  const got = parseLog('motion', rows('{"activity":"think","at_ms":1795276206919,"duration":0.25,"from":"a","to":"b"}', 'not json'), 5);
  assert.deepEqual(got.map((l) => [l.level, l.text, l.at]), [['dbg', 'think · a → b · 0.25 s', 1795276206919], ['dbg', 'not json', 1795276206919]]);
  assert.equal(parseLog('agentd', rows('2026-11-22T14:05:00.000+08:00 pid=7 turn settled turn_id=t-42 state=completed'), null)[0]!.turn, 't-42');
  // agentd ends each line of a turn with its trace_id.
  assert.equal(parseLog('agentd', rows('2026-11-22T14:05:00.000+08:00 pid=7 agentd: ritual settle failed: TimeoutError trace_id=e539a78b-c8ef-4346-8b12-ae6ead581e57'), null)[0]!.turn,
    'e539a78b-c8ef-4346-8b12-ae6ead581e57');
  assert.equal(parseLog('helper', rows('ready'), 9)[0]!.at, 9, 'a line with no time anywhere takes the fallback');
});

const dir = mkdtempSync(join(tmpdir(), 'logs-ops-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const logs = join(dir, 'logs');
mkdirSync(logs, { recursive: true });
const agentdState = join(dir, 'agentd');
const ctx = { config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null, agentdStateDir: agentdState } } as OpsContext;
const ops = logsOps(ctx);
type Read = { lines: LogLine[]; cursor: Record<string, number>; truncated: string[];
  sources?: Array<{ id: string; file: string; bytes: number; exists: boolean }> };
const read = (req: unknown) => ops['logs.read']!([req], null as never) as Read;
const iso = (s: number) => new Date(Date.UTC(2026, 10, 22, 6, 0, s)).toISOString();

test('logs.sources lists the nine fixed files, ui.log in a test support dir’s logs', () => {
  writeFileSync(join(logs, 'agentd.log'), '');
  writeFileSync(join(logs, 'ui.log'), `${iso(0)}\tmain\t#/x\tboom\t\n`);
  const got = ops['logs.sources']!([], null as never) as { dirs: { support: string; web: string }; sources: Array<{ id: string; file: string; bytes: number; exists: boolean }> };
  assert.deepEqual(got.sources.map((s) => s.file), ['agentd.log', 'companion.log', 'avatar.log', 'helper.log', 'services.log',
    'gsv_cpp/logs/server.out', 'gsv_cpp/logs/sidecar.out', 'ui.log', 'motion.jsonl']);
  assert.equal(got.dirs.web, `${dir}/logs`);
  assert.deepEqual(got.sources.filter((s) => s.exists).map((s) => s.id), ['agentd', 'ui']);
  assert.ok(got.sources.find((s) => s.id === 'ui')!.bytes > 0);
});

test('logs.read: the tail of each source merged by time, then only what was written since; an unfinished line waits', () => {
  writeFileSync(join(logs, 'agentd.log'), `${iso(1)} pid=1 agentd: one\n${iso(3)} pid=1 agentd: three\n${iso(5)} pid=1 agentd: half`);
  writeFileSync(join(logs, 'companion.log'), `${iso(2)} pid=2 supervisor: two\n`);
  const first = read({ sources: ['agentd', 'companion', 'helper'] });
  assert.deepEqual(first.lines.map((l) => l.text), ['agentd: one', 'supervisor: two', 'agentd: three']);
  assert.deepEqual(first.cursor, { agentd: Buffer.byteLength(`${iso(1)} pid=1 agentd: one\n${iso(3)} pid=1 agentd: three\n`), companion: Buffer.byteLength(`${iso(2)} pid=2 supervisor: two\n`), helper: 0 });
  appendFileSync(join(logs, 'agentd.log'), ' done\n');
  appendFileSync(join(logs, 'companion.log'), `${iso(6)} pid=2 supervisor: six\n`);
  const next = read({ sources: ['agentd', 'companion', 'helper'], after: first.cursor, includeSources: true });
  assert.deepEqual(next.lines.map((l) => l.text), ['agentd: half done', 'supervisor: six']);
  assert.deepEqual(next.sources?.map(({ id, bytes, exists }) => [id, bytes, exists]),
    [['agentd', next.cursor.agentd, true], ['companion', next.cursor.companion, true], ['helper', 0, false]]);
  assert.deepEqual(read({ sources: ['agentd', 'companion'], after: next.cursor }).lines, []);
  // Rotated: the new file is shorter than the cursor, so it is read from its start.
  writeFileSync(join(logs, 'companion.log'), `${iso(7)} pid=2 supervisor: fresh\n`);
  assert.deepEqual(read({ sources: ['companion'], after: next.cursor }).lines.map((l) => l.text), ['supervisor: fresh']);
});

test('logs.read caps a big file: the last 2 MiB, partial first line dropped, at most MAX_LINES lines', () => {
  const line = `${iso(9)} pid=1 agentd: ${'x'.repeat(100)}\n`;
  writeFileSync(join(logs, 'agentd.log'), line.repeat(Math.ceil((3 * 1024 * 1024) / line.length)));
  const got = read({ sources: ['agentd'] });
  assert.equal(got.lines.length, MAX_LINES);
  assert.ok(got.lines.every((l) => l.text === `agentd: ${'x'.repeat(100)}`));
  assert.deepEqual(got.truncated, ['agentd']);
});

test('logs.read over MAX_LINES new lines in two sources returns the rest at the next read, none lost', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 10, 22, 7, 0, 0) + ms).toISOString();
  const text = (source: string, parity: number) =>
    Array.from({ length: MAX_LINES }, (_, i) => `${at(i * 2 + parity)} pid=1 ${source}: n${i}\n`).join('');
  writeFileSync(join(logs, 'agentd.log'), '');
  writeFileSync(join(logs, 'companion.log'), '');
  const start = read({ sources: ['agentd', 'companion'] });
  writeFileSync(join(logs, 'agentd.log'), text('agentd', 0));
  writeFileSync(join(logs, 'companion.log'), text('supervisor', 1));
  const first = read({ sources: ['agentd', 'companion'], after: start.cursor });
  assert.equal(first.lines.length, MAX_LINES);
  const second = read({ sources: ['agentd', 'companion'], after: first.cursor });
  const seen = [...first.lines, ...second.lines].map((l) => `${l.source} ${l.off}`);
  assert.equal(new Set(seen).size, 2 * MAX_LINES, 'every line once');
  assert.deepEqual([first.truncated, second.truncated], [[], []]);
  assert.deepEqual(read({ sources: ['agentd', 'companion'], after: second.cursor }).lines, []);
});

test('logs.read: a source with no line among the MAX_LINES sent is not truncated; its lines come next', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 10, 22, 8, 0, 0) + ms).toISOString();
  writeFileSync(join(logs, 'agentd.log'), '');
  writeFileSync(join(logs, 'companion.log'), '');
  const start = read({ sources: ['agentd', 'companion'] });
  writeFileSync(join(logs, 'agentd.log'), Array.from({ length: MAX_LINES }, (_, i) => `${at(i)} pid=1 agentd: n${i}\n`).join(''));
  writeFileSync(join(logs, 'companion.log'), `${at(MAX_LINES)} pid=2 supervisor: late\n${at(MAX_LINES + 1)} pid=2 supervisor: later\n`);
  const first = read({ sources: ['agentd', 'companion'], after: start.cursor });
  assert.ok(first.lines.every((l) => l.source === 'agentd'));
  assert.deepEqual(first.truncated, []);
  assert.deepEqual(read({ sources: ['agentd', 'companion'], after: first.cursor }).lines.map((l) => l.text), ['supervisor: late', 'supervisor: later']);
});

test('logs.read takes source ids only: a path, an unknown id or a bad cursor is refused', () => {
  for (const req of [{ sources: ['../config.json'] }, { sources: ['/etc/hosts'] }, { sources: [] }, {}, { sources: ['agentd'], after: { agentd: -1 } },
    { sources: ['agentd'], after: { 'config.json': 0 } }]) {
    assert.throws(() => read(req), (e: unknown) => e instanceof BridgeFailure && e.code === 'invalid_args', JSON.stringify(req));
  }
  const none = logsOps({ config: { path: join(dir, 'config.json'), supportDir: null, devResources: null } } as OpsContext);
  assert.throws(() => none['logs.read']!([{ sources: ['agentd'] }], null as never), (e: unknown) => e instanceof BridgeFailure && e.code === 'failed');
});

test('logs.read reads the voice engine\'s two outputs from agentd\'s state dir; without one they read as missing', () => {
  const out = join(agentdState, 'gsv_cpp', 'logs');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'server.out'), '[gsv_server] engine ready (default, 1754 ms)\n[tts-stream a-1] error: boom (after 3 ms)\n');
  writeFileSync(join(out, 'sidecar.out'), '[sidecar] zh frontend warm in 2.2s (import 0.0s)\n');
  const got = read({ sources: ['voice', 'voiceText'], includeSources: true });
  assert.deepEqual(got.lines.map((l) => [l.source, l.level, l.text]), [
    ['voice', 'info', '[gsv_server] engine ready (default, 1754 ms)'], ['voice', 'err', '[tts-stream a-1] error: boom (after 3 ms)'],
    ['voiceText', 'info', '[sidecar] zh frontend warm in 2.2s (import 0.0s)']]);
  assert.deepEqual(got.sources?.map(({ id, exists }) => [id, exists]), [['voice', true], ['voiceText', true]]);
  appendFileSync(join(out, 'server.out'), '[http] POST /tts -> 200\n');
  assert.deepEqual(read({ sources: ['voice'], after: got.cursor }).lines.map((l) => l.text), ['[http] POST /tts -> 200']);
  const stateless = logsOps({ config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null, agentdStateDir: null } } as OpsContext);
  const none = stateless['logs.read']!([{ sources: ['voice'], includeSources: true }], null as never) as Read;
  assert.deepEqual([none.lines, none.cursor, none.sources?.map((s) => s.exists)], [[], { voice: 0 }, [false]]);
});

type ErrorRow = { source: string; at: number; component: string; code: string; message: string; detail: string | null; turn_id: string | null;
  trace_id: string | null; req: string | null; count: number };
const errorRows = () => (ops['logs.errors']!([], null as never) as { records: ErrorRow[] }).records;
const rec = (s: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({ t: iso(s), component: 'bridge', code: 'op_failed', message: `m${s}`, count: 1, ...more });

test('logs.errors: error.jsonl and agentd-error.jsonl newest first; a line that is not a record is skipped', () => {
  assert.deepEqual(errorRows(), []);
  writeFileSync(join(logs, 'error.jsonl'), `${rec(1)}\nnot json\n${rec(4, { detail: 'd', req: 'logs.read', count: 3 })}\n`);
  writeFileSync(join(logs, 'agentd-error.jsonl'), `${JSON.stringify({ t: iso(2), component: 'agentd', code: 'timeout', message: 'text turn failed: TimeoutError',
    turn_id: 't1', trace_id: 'tr1', count: 1 })}\n{"t":"x","component":"agentd","code":"c","message":"m"}\n5\n`);
  const got = errorRows();
  assert.deepEqual(got.map((r) => [r.source, r.code, r.message]), [['shell', 'op_failed', 'm4'], ['agentd', 'timeout', 'text turn failed: TimeoutError'],
    ['shell', 'op_failed', 'm1']]);
  assert.deepEqual(got[0], { source: 'shell', at: Date.parse(iso(4)), component: 'bridge', code: 'op_failed', message: 'm4', detail: 'd', turn_id: null,
    trace_id: null, req: 'logs.read', count: 3 });
  assert.deepEqual([got[1]!.turn_id, got[1]!.trace_id], ['t1', 'tr1']);
});

test('logs.errors reads the last MAX_ERROR_RECORDS lines of each file', () => {
  writeFileSync(join(logs, 'error.jsonl'), `${Array.from({ length: MAX_ERROR_RECORDS + 20 }, (_, i) => rec(10, { message: `n${i}` })).join('\n')}\n`);
  writeFileSync(join(logs, 'agentd-error.jsonl'), '');
  const got = errorRows();
  assert.equal(got.length, MAX_ERROR_RECORDS);
  assert.equal(got[0]!.message, `n${MAX_ERROR_RECORDS + 19}`);
  assert.equal(got.at(-1)!.message, 'n20');
});

test('avatar lines without NSLog prefix (Windows efw) parse as individual records beyond 200 lines', () => {
  const input = rows(
    '2026-11-22T14:05:00.000Z [info] startup ok',
    ...Array.from({ length: 220 }, (_, i) => `2026-11-22T14:05:01.${String(i).padStart(3, '0')}Z [warn] frame ${i}`),
  );
  const got = parseLog('avatar', input, null);
  assert.equal(got.length, 221);
  assert.deepEqual(brief(got.slice(0, 3)), [
    ['info', '[info] startup ok', 0],
    ['warn', '[warn] frame 0', 0],
    ['warn', '[warn] frame 1', 0],
  ]);
  assert.equal(got.at(-1)!.text, '[warn] frame 219');
});
