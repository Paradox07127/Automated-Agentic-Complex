// `supervisor.state`'s CPU and memory, `desktop.onState`'s current screen and the hide that expires.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentScreen } from '../src/common/current-screen.ts';
import { desktopScreens } from '../src/common/desktop-screens.ts';
import type { ServiceView } from '../src/common/runtime.ts';
import { AvatarVisibility, HIDE_EXPIRY_MS } from '../src/common/visibility-reason.ts';
import type { HelperReply } from '../src/main/helper/client.ts';
import { cpuSecondsReader, processUsageReader, psCpuSeconds } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory, psResidentMB, supervisorOps } from '../src/main/ops/supervisor.ts';

const PS = process.platform === 'win32' ? "ps is macOS's" : false;

/** `supervisor.state` over a running agentd and avatar with these pids and CPU seconds. */
function state(ctx: Partial<OpsContext>) {
  const ops = supervisorOps({ supervisor: { state: () => ({ kind: 'running' }), pid: () => process.pid, restart() {},
    avatar: () => ({ kind: 'running' }), avatarPid: () => undefined }, ...ctx } as OpsContext);
  return () => ops['supervisor.state']!([], undefined as never) as Record<string, Record<string, unknown>>;
}

test('supervisor.state: CPU as a percent of one core since the last read, null on the first; no pid, no reading', { skip: PS }, async () => {
  let seconds = 10;
  const read = state({ cpuSeconds: () => seconds });
  const before = performance.now();
  const first = read();
  const afterFirst = performance.now();
  assert.equal(first.agentd!.cpuPercent, null);
  assert.ok(typeof first.agentd!.memoryMB === 'number' && first.agentd!.memoryMB > 1, `memory ${first.agentd!.memoryMB}`);
  assert.deepEqual([first.avatar!.cpuPercent, first.avatar!.memoryMB, first.avatar!.pid], [null, null, null]);
  await new Promise((r) => setTimeout(r, 100));
  seconds += 0.05;
  const beforeSecond = performance.now();
  const share = read().agentd!.cpuPercent as number;
  // 0.05 CPU seconds over the time between the two reads, which the timer may stretch on a busy machine.
  const least = 5000 / (performance.now() - before), most = 5000 / (beforeSecond - afterFirst);
  assert.ok(share >= least && share <= most, `cpu ${share} outside ${least}..${most}`);
});

test('supervisor.state on Windows has no memory; without a CPU reader no CPU', () => {
  const read = state({ platform: 'windows', cpuSeconds: null });
  read();
  const s = read();
  assert.deepEqual([s.agentd!.cpuPercent, s.agentd!.memoryMB, s.agentd!.state], [null, null, 'running']);
});

test('supervisor.state on Windows: CPU from the helper\'s process.usage, each read showing the answer to the one before', async () => {
  let ns = 10e9;
  const asked: unknown[] = [];
  const helper = { request: async (op: string, params: Record<string, unknown>): Promise<HelperReply> => {
    asked.push([op, params]);
    return { ok: true, result: { usage: [{ pid: process.pid, cpu_time_ns: ns, resident_bytes: 1 }] } };
  } };
  const cpuSeconds = cpuSecondsReader('windows', helper)!;
  assert.equal(cpuSeconds(process.pid), null, 'no answer yet');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [['process.usage', { pids: [process.pid] }]]);
  assert.equal(cpuSeconds(process.pid), 10);
  const read = state({ platform: 'windows', cpuSeconds });
  assert.equal(read().agentd!.cpuPercent, null, 'the first read has nothing to compare');
  await new Promise((r) => setTimeout(r, 100));
  ns += 0.05e9;
  const beforeSample = performance.now();
  read();
  const afterSample = performance.now();
  await new Promise((r) => setTimeout(r, 100));
  const beforeNext = performance.now();
  const share = read().agentd!.cpuPercent as number;
  const least = 5000 / (performance.now() - beforeSample), most = 5000 / (beforeNext - afterSample);
  assert.ok(share >= least && share <= most, `cpu ${share} outside ${least}..${most}`);
  assert.equal(cpuSecondsReader('windows', null), null, 'no helper, no CPU');
  assert.equal(cpuSecondsReader('mac', null), psCpuSeconds);
  const macUsage = processUsageReader({
    request: async () => ({ ok: true, result: { usage: [{ pid: process.pid, cpu_time_ns: 4e9, resident_bytes: 64 * 1024 * 1024 }] } }),
  });
  assert.equal(macUsage.cpuSeconds(process.pid), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(macUsage.cpuSeconds(process.pid), 4);
  assert.equal(macUsage.residentMB(process.pid), 64);
  assert.ok(cpuSecondsReader('mac', { request: async () => ({ ok: true, result: { usage: [] } }) }) !== psCpuSeconds);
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
  const cpuSeconds = cpuSecondsReader('windows', { request: async () => reply })!;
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

test('ProcessHistory keeps the last readings of each process, oldest first, and supervisor.state carries them', () => {
  let seconds = 10, avatarPid: number | undefined;
  const ports = { platform: 'windows' as const, cpuSeconds: () => seconds,
    supervisor: { state: () => ({ kind: 'running' as const }), pid: () => process.pid, avatar: () => ({ kind: 'stopped' as const }),
      avatarPid: () => avatarPid } };
  const history = new ProcessHistory(ports, 3);
  assert.deepEqual(history.of('agentd'), []);
  for (const at of [1000, 2000, 3000, 4000]) {
    avatarPid = at >= 3000 ? process.pid : undefined;
    history.sample(at);
    seconds += 1;
  }
  const agentd = history.of('agentd');
  assert.deepEqual(agentd.map((r) => r.at), [2000, 3000, 4000], 'past 3 the oldest goes');
  assert.ok(agentd.every((r) => typeof r.cpuPercent === 'number' && r.memoryMB === null), 'Windows reads no memory');
  assert.deepEqual(history.of('avatar').slice(0, 2).map((r) => [r.at, r.cpuPercent]), [[2000, null], [3000, null]],
    'a stopped process and a first read have no CPU');
  assert.equal(typeof history.of('avatar')[2]!.cpuPercent, 'number');
  const ops = supervisorOps({ ...ports, supervisor: { ...ports.supervisor, restart() {} }, processHistory: history } as unknown as OpsContext);
  const s = ops['supervisor.state']!([], undefined as never) as Record<string, Record<string, unknown>>;
  const onDemand = history.of('agentd');
  assert.deepEqual(onDemand.slice(0, -1), agentd.slice(1));
  assert.ok(onDemand.at(-1)!.at > agentd.at(-1)!.at);
  assert.deepEqual([s.agentd!.history, s.avatar!.history], [onDemand, history.of('avatar')]);
});

test('the voice engine\'s gsv_server and text sidecar are sampled while agentd names their pids, and dropped once it does not', () => {
  let pids: { server: number | null; sidecar: number | null } | null = null;
  const ports = { platform: 'windows' as const, cpuSeconds: () => 1, voicePids: () => pids,
    supervisor: { state: () => ({ kind: 'running' as const }), pid: () => process.pid, avatar: () => ({ kind: 'stopped' as const }) } };
  const history = new ProcessHistory(ports, 10);
  const ops = supervisorOps({ ...ports, supervisor: { ...ports.supervisor, restart() {} }, processHistory: history } as unknown as OpsContext);
  const state = () => ops['supervisor.state']!([], undefined as never) as Record<string, Record<string, unknown>>;
  history.sample(1000);
  assert.deepEqual(Object.keys(state()), ['agentd', 'avatar']);
  assert.deepEqual(history.of('voice'), []);
  pids = { server: process.pid, sidecar: null };
  history.sample(2000);
  assert.deepEqual(Object.keys(state()), ['agentd', 'avatar', 'voice'], 'the sidecar is listed only with its pid');
  pids = { server: process.pid, sidecar: process.pid };
  history.sample(3000);
  const both = state();
  assert.deepEqual(Object.keys(both), ['agentd', 'avatar', 'voice', 'voiceText']);
  assert.deepEqual([both.voice!.state, both.voice!.pid, both.voiceText!.pid], ['running', process.pid, process.pid]);
  // supervisor.state's own on-demand readings come at the clock's time, after these.
  assert.deepEqual(history.of('voice').map((r) => r.at).filter((at) => at <= 3000), [2000, 3000]);
  assert.deepEqual(both.voiceText!.history, history.of('voiceText'));
  // agentd restarted: the shell forgets the pids until /diag/state names them again.
  pids = null;
  assert.deepEqual(Object.keys(state()), ['agentd', 'avatar']);
});

test('psResidentMB reads a process\'s resident memory in MB; a gone process is null', { skip: PS }, () => {
  const mb = psResidentMB(process.pid);
  assert.ok(mb !== null && mb > 1 && mb < 100_000, `memory ${mb}`);
  assert.equal(psResidentMB(99_999_999), null);
});

test("current screen: her placement's display in the fullscreen viewport, else the screen under her window's bottom middle", () => {
  const screens = [{ id: 1, frame: { x: 0, y: 0, w: 1000, h: 800 }, visibleFrame: { x: 0, y: 0, w: 1000, h: 780 } },
    { id: 2, frame: { x: 1000, y: 0, w: 800, h: 600 }, visibleFrame: { x: 1000, y: 0, w: 800, h: 580 } }];
  assert.equal(currentScreen('fullscreen', 2, { x: 10, y: 10, w: 100, h: 100 }, screens), '2');
  assert.equal(currentScreen('fullscreen', null, { x: 10, y: 10, w: 100, h: 100 }, screens), null);
  // Her foot (x 1050, y 100) is on the second screen, though most of the window is on the first.
  assert.equal(currentScreen('window', null, { x: 900, y: 100, w: 300, h: 400 }, screens), '2');
  assert.equal(currentScreen('window', null, { x: 400, y: 0, w: 200, h: 300 }, screens), '1');
  // The right and top edges are outside, as CGRect.contains.
  assert.equal(currentScreen('window', null, { x: 1700, y: 600, w: 200, h: 100 }, screens), null);
  assert.equal(currentScreen('window', 1, null, screens), null);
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
