// `supervisor.state`'s CPU and memory, `desktop.onState`'s current screen and the hide that expires.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AvatarVisibility, HIDE_EXPIRY_MS } from '../src/common/visibility-reason.ts';
import type { HelperReply } from '../src/main/helper/client.ts';
import { processUsageReader } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory, supervisorOps } from '../src/main/ops/supervisor.ts';
import { cpuSecondsReader } from '../src/main/platform/index.ts';

/** `supervisor.state` over a running agentd and avatar with these pids and CPU seconds. */
function state(ctx: Partial<OpsContext>) {
  const ops = supervisorOps({ supervisor: { state: () => ({ kind: 'running' }), pid: () => process.pid, restart() {},
    avatar: () => ({ kind: 'running' }), avatarPid: () => undefined }, ...ctx } as OpsContext);
  return () => ops['supervisor.state']!([], undefined as never) as Record<string, Record<string, unknown>>;
}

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
