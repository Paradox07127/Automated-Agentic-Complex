// 诊断's 日志 tab log reads: each source's line format, and `logs.read` over files in a scratch support dir
// (tails, increments, a rotated file, the caps and the refused requests).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { logsOps, MAX_LINES } from '../src/main/ops/logs.ts';
import type { LogLine } from '../../../protocol/ui-bridge/shell.mts';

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

test('logs.sources lists the motion journal only where a renderer writes it, on macOS', () => {
  const ids = (platform: 'mac' | 'windows') =>
    (logsOps({ ...ctx, platform })['logs.sources']!([], null as never) as { sources: Array<{ id: string }> }).sources.map((s) => s.id);
  assert.ok(ids('mac').includes('motion'));
  assert.deepEqual(ids('windows'), ids('mac').filter((id) => id !== 'motion'));
});

test('logs.read takes source ids only: a path, an unknown id or a bad cursor is refused', () => {
  for (const req of [{ sources: ['../config.json'] }, { sources: ['/etc/hosts'] }, { sources: [] }, {}, { sources: ['agentd'], after: { agentd: -1 } },
    { sources: ['agentd'], after: { 'config.json': 0 } }]) {
    assert.throws(() => read(req), (e: unknown) => e instanceof BridgeFailure && e.code === 'invalid_args', JSON.stringify(req));
  }
  const none = logsOps({ config: { path: join(dir, 'config.json'), supportDir: null, devResources: null } } as OpsContext);
  assert.throws(() => none['logs.read']!([{ sources: ['agentd'] }], null as never), (e: unknown) => e instanceof BridgeFailure && e.code === 'failed');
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
