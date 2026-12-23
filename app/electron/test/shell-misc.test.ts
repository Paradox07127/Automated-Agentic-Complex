import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AvatarVisibility } from '../src/common/visibility-reason.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

test('each process counts once under the child that started it, and one that ended takes nothing off the others', async () => {
  let n = 0;
  const member = (pid: number, root: number, cpu: number) => ({
    pid, root_pid: root, parent_pid: root, name: 'worker', cpu_time_ns: cpu, memory_bytes: 2 ** 20, gpu_percent: null, gpu_memory_bytes: null,
  });
  const history = new ProcessHistory();
  const ctx = { supervisor: { state: () => ({ kind: 'running' }), pid: () => 123, avatar: () => ({ kind: 'stopped' }) },
    voicePids: async () => ({ server: 456, sidecar: null }),
    helper: { request: async () => ({ ok: true, result: { at_ns: ++n * 100, cpu_total_ns: n * 800, gpu: null, usage: [
      member(process.pid, process.pid, 10 * n), member(123, 123, n * 20), member(234, 123, n * 40),
      member(456, 456, n * 8), n === 1 ? member(678, 123, 5000) : member(789, 123, 7000),
    ] } }) } } as unknown as OpsContext;
  await Promise.all([history.read(ctx), history.read(ctx)]);
  const { parts } = await history.read(ctx);
  assert.equal(parts.reduce((a, p) => a + (p.cpuPercent ?? 0), 0), 9.75);
  const of = (child: 'agentd' | 'voice', pid: number) => { const r = history.current(child, pid)!; return [r.cpuPercent, r.memoryMB]; };
  assert.deepEqual([of('agentd', 123), of('voice', 456)], [[7.5, 3], [1, 1]]);
  assert.equal(history.current('agentd', 444), undefined, 'started again');
});

test('she stays hidden while the user hid her; a hide by hot key ends after a while', () => {
  let running = 0, end = () => {}, expired = 0;
  const v = new AvatarVisibility({ after: (_ms, fn) => { running += 1; end = fn; return () => { running -= 1; }; }, expired: () => { expired += 1; } });
  v.set(true, 'hotkey');
  end();
  assert.equal(expired, 1);
  v.set(true, 'hotkey');
  v.set(true, 'user');
  assert.equal(running, 0);
});
