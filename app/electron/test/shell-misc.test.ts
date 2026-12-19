// `supervisor.state`'s CPU and memory, `desktop.onState`'s current screen and the hide that expires.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentScreen } from '../src/common/current-screen.ts';
import { desktopScreens } from '../src/common/desktop-screens.ts';
import type { ServiceView } from '../src/common/runtime.ts';
import { AvatarVisibility, HIDE_EXPIRY_MS } from '../src/common/visibility-reason.ts';
import type { HelperReply } from '../src/main/helper/client.ts';
import { processUsageReader } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory, supervisorOps } from '../src/main/ops/supervisor.ts';
import { cpuSecondsReader, parsePsCpuTime } from '../src/main/platform/index.ts';


/** `supervisor.state` over a running agentd and avatar with these pids and CPU seconds. */
function state(ctx: Partial<OpsContext>) {
  const ops = supervisorOps({ supervisor: { state: () => ({ kind: 'running' }), pid: () => process.pid, restart() {},
    avatar: () => ({ kind: 'running' }), avatarPid: () => undefined }, ...ctx } as OpsContext);
  return () => ops['supervisor.state']!([], undefined as never) as Record<string, Record<string, unknown>>;
}

test('supervisor.state without a memory reader has no memory; without a CPU reader no CPU', () => {
  const read = state({ cpuSeconds: null });
  read();
  const s = read();
  assert.deepEqual([s.agentd!.cpuPercent, s.agentd!.memoryMB, s.agentd!.state], [null, null, 'running']);
});

test('avatar stats on Windows: CPU from the helper\'s process.usage, each read showing the answer to the one before', async () => {
  let ns = 10e9;
  const asked: unknown[] = [];
  const helper = { request: async (op: string, params: Record<string, unknown>): Promise<HelperReply> => {
    asked.push([op, params]);
    return { ok: true, result: { usage: [{ pid: process.pid, cpu_time_ns: ns, resident_bytes: 1 }] } };
  } };
  const cpuSeconds = processUsageReader(helper).cpuSeconds;
  assert.equal(cpuSeconds(process.pid), null, 'no answer yet');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [['process.usage', { pids: [process.pid] }]]);
  assert.equal(cpuSeconds(process.pid), 10);
  assert.equal(cpuSecondsReader(() => {}, 'windows'), null, 'no helper, no CPU');
  assert.equal(typeof cpuSecondsReader(() => {}, 'mac'), 'function');
  const macUsage = processUsageReader({
    request: async () => ({ ok: true, result: { usage: [{ pid: process.pid, cpu_time_ns: 4e9, resident_bytes: 64 * 1024 * 1024 }] } }),
  });
  assert.equal(macUsage.cpuSeconds(process.pid), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(macUsage.cpuSeconds(process.pid), 4);
  assert.equal(macUsage.residentMB(process.pid), 64);
  let rssCalls = 0;
  const rssOnly = processUsageReader({
    request: async () => {
      rssCalls += 1;
      return { ok: true, result: { usage: [{ pid: 99, cpu_time_ns: 1e9, resident_bytes: 32 * 1024 * 1024 }] } };
    },
  });
  assert.equal(rssOnly.residentMB(99), null);
  assert.equal(rssOnly.residentMB(99), null, 'in-flight request deduplicated');
  await new Promise((r) => setImmediate(r));
  assert.equal(rssCalls, 1);
  assert.equal(rssOnly.residentMB(99), 32);
});

test('the helper CPU reader forgets a pid the helper no longer lists or fails for', async () => {
  let reply: HelperReply = { ok: true, result: { usage: [{ pid: 7, cpu_time_ns: 2e9, resident_bytes: 1 }] } };
  const cpuSeconds = processUsageReader({ request: async () => reply }).cpuSeconds;
  cpuSeconds(7);
  await new Promise((r) => setImmediate(r));
  reply = { ok: true, result: { usage: [] } };
  assert.equal(cpuSeconds(7), 2);
  await new Promise((r) => setImmediate(r));
  reply = { ok: false, error: { code: 'helper_exited', message: 'gone' } };
  assert.equal(cpuSeconds(7), null, 'gone');
  await new Promise((r) => setImmediate(r));
  assert.equal(cpuSeconds(7), null);
});

test('supervisor.state lists the ssh and local services by id, external as external', () => {
  assert.deepEqual(Object.keys(state({})()), ['agentd', 'avatar']);
  const views: Record<string, ServiceView> = {
    tts: { mode: 'ssh', state: { kind: 'external' }, pid: null, detail: null, reachable: null },
    motion: { mode: 'url', state: null, pid: null, detail: null, reachable: true },
    mocap: { mode: 'off', state: null, pid: null, detail: null, reachable: null },
    llm: { mode: 'local', state: { kind: 'backoff', seconds: 4 }, pid: null, detail: 'exit 1', reachable: null },
  };
  const services = { view: (id: string) => views[id]!, start: async () => ({ ok: true, line: null }) as const,
    stop: async () => ({ ok: true, line: null }) as const, restart: async () => ({ ok: true, line: null }) as const, saved() {} };
  const listed = state({ services })();
  assert.deepEqual(Object.keys(listed), ['agentd', 'avatar', 'tts', 'llm']);
  assert.deepEqual(listed.tts, { state: 'external', pid: null, backoff: null, code: null, detail: null, cpuPercent: null, memoryMB: null, history: [] });
  assert.deepEqual([listed.llm!.state, listed.llm!.backoff], ['backoff(4)', 4]);
});

test('both views count each PID once, including nested workers, without subtracting exited processes', async () => {
  let n = 0;
  const member = (pid: number, root: number, cpu: number) => ({
    pid, root_pid: root, parent_pid: root, name: 'worker', cpu_time_ns: cpu, memory_bytes: 2 ** 20,
    gpu_percent: null, gpu_memory_bytes: null,
  });
  const history = new ProcessHistory();
  const ctx = { processHistory: history, supervisor: { state: () => ({ kind: 'running' }), pid: () => 123,
    avatar: () => ({ kind: 'stopped' }), restart() {} }, voicePids: () => ({ server: 456, sidecar: null }),
    helper: { request: async (op: string, params: { pids: number[] }) => {
      assert.equal(op, 'system.usage');
      assert.deepEqual(params.pids, [process.pid, 123, 456]);
      ++n;
      return { ok: true, result: { at_ns: n * 100, cpu_total_ns: n * 800, gpu: null, usage: [
        member(process.pid, process.pid, 10 * n), member(123, 123, n * 20), member(234, 123, n * 40),
        member(456, 456, n * 8), n === 1 ? member(678, 123, 5000) : member(789, 123, 7000),
      ] } };
    } },
  } as unknown as OpsContext;
  const read = state(ctx);
  const [first] = await Promise.all([history.read(ctx), history.read(ctx)]);
  assert.equal(n, 1);
  assert.ok(first.parts.every((p) => p.cpuPercent === null));
  assert.equal(history.of('agentd')[0]?.memoryMB, 3);
  const next = await history.read(ctx);
  assert.equal(next.parts.find((p) => p.pid === 789)?.cpuPercent, null);
  assert.equal(next.parts.reduce((a, p) => a + (p.cpuPercent ?? 0), 0), 9.75);
  const rows = read();
  assert.deepEqual([rows.agentd!.cpuPercent, rows.agentd!.memoryMB], [7.5, 3]);
  assert.deepEqual([rows.voice!.cpuPercent, rows.voice!.memoryMB], [1, 1]);
  assert.equal(rows.avatar!.cpuPercent, null);
  assert.equal(history.current('agentd', 444), undefined);
  assert.deepEqual(rows.agentd!.history, history.of('agentd'));
});

test("current screen: her placement's display", () => {
  assert.equal(currentScreen(2), '2');
  assert.equal(currentScreen(null), null);
});

test("desktop.onState's screens mark the one she stands on as current, none when she is on none", () => {
  const displays = [{ id: 1, label: '内建显示器' }, { id: 69733382, label: 'DELL U2720Q' }];
  assert.deepEqual(desktopScreens('69733382', displays),
    [{ id: '1', name: '内建显示器', current: false }, { id: '69733382', name: 'DELL U2720Q', current: true }]);
  assert.deepEqual(desktopScreens(null, displays).map((s) => s.current), [false, false]);
});

test('a non-user/non-fullscreen hide expires after 30 minutes with hide_expired; user stays hidden', () => {
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const expired: number[] = [];
  const v = new AvatarVisibility({
    after: (ms, fn) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
    expired: () => expired.push(1),
  });
  assert.equal(v.reason, null);
  v.set(true, 'user');
  assert.deepEqual([v.reason, timers.length], ['user', 0]);
  v.set(false, 'user');
  v.set(true, 'fullscreen');
  assert.deepEqual([v.reason, timers.length], ['fullscreen', 0]);
  v.set(true, 'hotkey');
  assert.deepEqual([v.reason, timers.length, timers[0]!.ms], ['hotkey', 1, HIDE_EXPIRY_MS]);
  timers[0]!.fn();
  assert.deepEqual(expired, [1]);
  v.set(false, 'hide_expired');
  assert.deepEqual([v.reason, timers.length], ['hide_expired', 1]);
  v.set(true, 'hotkey');
  assert.equal(timers.length, 2);
  v.set(true, 'user');
  assert.equal(timers[1]!.cancelled, true);
});

test('hiddenUntil is when an expiring hide ends, epoch ms; null for show, fullscreen and user', () => {
  let now = 1_000;
  const v = new AvatarVisibility({ after: () => () => {}, expired: () => {}, now: () => now });
  assert.equal(v.hiddenUntil, null);
  v.set(true, 'user');
  assert.equal(v.hiddenUntil, null);
  now = 5_000;
  v.set(true, 'fullscreen');
  assert.equal(v.hiddenUntil, null);
  v.set(true, 'hotkey');
  assert.equal(v.hiddenUntil, 5_000 + HIDE_EXPIRY_MS);
  v.set(false, 'user');
  assert.equal(v.hiddenUntil, null);
});

test('parsePsCpuTime parses ps elapsed CPU formats and rejects invalid text', () => {
  assert.equal(parsePsCpuTime('0:01.25'), 1.25);
  assert.equal(parsePsCpuTime('02:03.50\n'), 123.5);
  assert.equal(parsePsCpuTime('1:02:03.5'), 3723.5);
  assert.equal(parsePsCpuTime('2-01:00:00.25'), 2 * 86400 + 3600.25);
  assert.equal(parsePsCpuTime(''), null);
  assert.equal(parsePsCpuTime('not-a-time'), null);
});

test('cpuSecondsReader refreshes asynchronously without blocking, deduplicates in-flight reads, and clears gone pids', async () => {
  assert.equal(cpuSecondsReader(() => {}, 'windows'), null);
  let calls = 0;
  let resolveNext: ((v: number | null) => void) | null = null;
  const reader = cpuSecondsReader(() => {}, 'mac', () => {
    calls += 1;
    return new Promise<number | null>((resolve) => { resolveNext = resolve; });
  })!;
  // First call returns null immediately and starts one async read; concurrent calls deduplicate.
  assert.equal(reader(42), null);
  assert.equal(reader(42), null);
  assert.equal(calls, 1);
  resolveNext!(12.5);
  await new Promise((r) => setImmediate(r));
  // Subsequent call returns cached value immediately and kicks off next refresh.
  assert.equal(reader(42), 12.5);
  assert.equal(calls, 2);
  // Process gone clears cached value on completion.
  resolveNext!(null);
  await new Promise((r) => setImmediate(r));
  assert.equal(reader(42), null);
  assert.equal(calls, 3);
  resolveNext!(null);
});
