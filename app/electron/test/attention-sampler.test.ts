// The attention loop (src/main/attention/): its beats, presence edges and failure paths, on a
// fake platform helper, a fake agentd and a fake clock. Nothing here samples the real system.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../src/common/attention.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { type AttentionPorts, NO_ANSWER, startAttention } from '../src/main/attention/sampler.ts';
import { settle } from './wait.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });
type Answer = HelperAnswer | ((params: Record<string, unknown>) => HelperAnswer | Promise<HelperAnswer>);

/** `attention.sample`: TextEdit in front on a 1440×900 display. */
function sampleResult(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: 1763539200, idle_s: 1, locked: false, secure_input: false,
    front: {
      pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit',
      window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
    },
    mouse_window: null, focus_role: null, focus_native_role: null, focus_window_role: null, focus_window_native_role: null,
    focus_window_subrole: null, camera_active: false, mic_active: false, audio_clients: [], input_counters: null, input_idles: null,
    video_pids: [], front_gpu_busy: null, capture_indicator: false,
    ...over,
  };
}

const SCREENS = ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] });

/** A promise settled from outside, for an answer that comes later. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}


/** C6 `fixtures/user-coarse-reply.json`. */
const LOCKED = { presence: 'locked', stage: 'offstage', doing: 'idle', absence: { id: '1795280400000-1', since: 1795280400 }, revision: 2, typing: false, paused: false };

/** `postCoarse` gives the status, `answer` the body of a 200 (LOCKED when absent). */
function setup(o: { helper?: Record<string, Answer>; post?: () => Promise<number>; postCoarse?: () => Promise<number>; answer?: () => unknown;
  aware?: boolean; sensing?: { input: boolean; redact: boolean }; blacklist?: BlacklistRules } = {}) {
  let clock = 1_763_539_200_000;
  let fire: (() => void) | null = null;
  let interval = 0;
  const timers = new Set<() => void>();
  const requests: [string, Record<string, unknown>][] = [];
  const posts: Record<string, unknown>[] = [];
  const coarse: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const samples: AttentionSample[] = [];
  const pauses: boolean[] = [];
  const helper: Record<string, Answer> = {
    'attention.sample': ok(sampleResult()), 'screens.list': SCREENS, 'presence.watch': (p) => ok({ watching: p.enabled }),
    ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<HelperAnswer> => {
    requests.push([op, params]);
    const a = helper[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const ports: AttentionPorts = {
    helper: { request },
    workspace: new WorkspaceWatch({ request }),
    axWatch: new AxWatchMux({ request }),
    media: () => true,
    helperY: appKitY,
    post: async (body) => { posts.push(body); return o.post ? o.post() : 200; },
    postCoarse: async (body) => {
      coarse.push(body);
      const status = o.postCoarse ? await o.postCoarse() : 200;
      return { status, body: status === 200 ? (o.answer ? o.answer() : LOCKED) : null };
    },
    aware: () => o.aware ?? true,
    blacklist: () => o.blacklist ?? NO_RULES,
    sensing: () => o.sensing ?? { input: true, redact: true },
    ownPids: () => [4000],
    now: () => clock,
    every: (ms, fn) => { interval = ms; fire = fn; return () => { fire = null; }; },
    after: (_ms, fn) => { timers.add(fn); return () => { timers.delete(fn); }; },
    log: (line) => logs.push(line),
    onSample: (s) => samples.push(s),
    onSystemPaused: (p) => pauses.push(p),
  };
  const sampler = startAttention(ports);
  return {
    sampler, helper, requests, posts, coarse, logs, samples, pauses, axWatch: ports.axWatch,
    get interval() { return interval; },
    get running() { return fire !== null; },
    now: () => clock,
    async second() { clock += 1000; fire?.(); await settle(20); },
    /** The window-event debounce runs out. */
    async debounce() {
      await settle(20);
      const due = [...timers];
      timers.clear();
      for (const fn of due) fn();
      await settle(20);
    },
    advance(ms: number) { clock += ms; },
    ops: () => requests.map(([op]) => op),
    async edge(edge: string) { sampler.event('presence.edge', { edge }); await settle(20); },
  };
}

test('no beat before agentd runs; a sample and a POST each 2 s while it runs; none after it stops', async () => {
  const t = setup();
  t.sampler.helper(true);
  await t.second();
  assert.equal(t.posts.length, 0);
  t.sampler.agentd(true);
  assert.equal(t.interval, 2000);
  await t.second();
  await t.second();
  assert.equal(t.posts.length, 2);
  assert.equal((t.posts[0]!.front as Record<string, unknown>).title, 'notes.txt');
  t.sampler.agentd(false);
  assert.equal(t.running, false);
});

test('the posted front title is the focused window\'s AX title when the helper gives one, else the window title', async () => {
  const front = (sampleResult().front as Record<string, unknown>);
  const ax = setup({ helper: { 'attention.sample': ok(sampleResult({ front: { ...front, focused_window_title: 'notes.txt — Edited' } })) } });
  ax.sampler.agentd(true);
  await ax.second();
  assert.equal((ax.posts[0]!.front as Record<string, unknown>).title, 'notes.txt — Edited');
  const windows = setup();
  windows.sampler.agentd(true);
  await windows.second();
  assert.equal((windows.posts[0]!.front as Record<string, unknown>).title, 'notes.txt', 'no focused_window_title (Windows)');
});

test('the sample asks for titles only once agentd answered it is not paused, at once; input counts only while sense_input_counts is on', async () => {
  const on = setup();
  on.sampler.agentd(true);
  await on.second();
  assert.deepEqual(on.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p),
    [{ include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true },
      { include_titles: true, include_input: true, include_audio: false, signals_only: false, include_media: false }]);
  const off = setup({ sensing: { input: false, redact: true },
    helper: { 'attention.sample': ok(sampleResult({ audio_clients: [{ pid: 9, app_id: 'us.zoom.xos', name: 'zoom', running_input: true, running_output: null }] })) } });
  off.sampler.agentd(true);
  await off.second();
  assert.deepEqual(off.requests.find(([op]) => op === 'attention.sample')![1],
    { include_titles: false, include_input: false, include_audio: true, signals_only: false, include_media: true });
  assert.equal('input' in off.posts[0]!, false);
});

test('input counts come from the helper counters, and restart from zero when the helper restarts', async () => {
  let keys = 1000;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({
    input_counters: { keys, left_clicks: 0, right_clicks: 0, scrolls: 0, moves: 0 }, input_idles: { key: 0, pointer: 0, scroll: 0, click: 0 } })) } });
  t.sampler.helper(true);
  t.sampler.agentd(true);
  await t.second();
  keys = 1004;
  await t.second();
  assert.equal((t.posts.at(-1)!.input as Record<string, unknown>).keys_10s, 4);
  t.sampler.helper(false);
  t.sampler.helper(true);
  keys = 3;
  await t.second();
  assert.equal((t.posts.at(-1)!.input as Record<string, unknown>).keys_10s, 0);
});

test('heartbeats during a beat in flight start one beat right after it, not one each', async () => {
  const post = later<number>();
  const t = setup({ post: () => post.promise });
  t.sampler.agentd(true);
  await t.second();
  await t.second();
  await t.second();
  assert.equal(t.ops().filter((op) => op === 'attention.sample').length, 2);
  post.resolve(200);
  await settle(20);
  assert.equal(t.ops().filter((op) => op === 'attention.sample').length, 3);
});

test('agentd not answering does not stop the beats (the attention post returns 0)', async () => {
  const t = setup({ post: async () => 0 });
  t.sampler.agentd(true);
  await t.second();
  const first = t.posts.length;
  await t.second();
  assert.ok(first >= 1 && t.posts.length > first, `${first} then ${t.posts.length}`);
});

test('without the helper nothing is posted, the failure is logged once, and the beats go on', async () => {
  let up = false;
  const t = setup({ helper: { 'attention.sample': () => (up ? ok(sampleResult()) : err('helper_exited')) } });
  t.sampler.agentd(true);
  await t.second();
  await t.second();
  assert.equal(t.posts.length, 0);
  assert.deepEqual(t.logs.filter((l) => l.startsWith('ATTENTION sample')), ['ATTENTION sample failed code=helper_exited']);
  up = true;
  await t.second();
  assert.equal(t.posts.length, 1);
});

test('presence.watch starts once, and a refused watch is retried on reconnect', async () => {
  const t = setup();
  t.sampler.helper(true);
  await settle(20);
  t.sampler.helper(false);
  t.sampler.helper(true);
  await settle(20);
  assert.deepEqual(t.requests.filter(([op]) => op === 'presence.watch'), [['presence.watch', { enabled: true }]]);
  const failed = setup({ helper: { 'presence.watch': err('helper_exited') } });
  failed.sampler.helper(true);
  await settle(20);
  failed.sampler.helper(false);
  failed.sampler.helper(true);
  await settle(20);
  assert.equal(failed.requests.filter(([op]) => op === 'presence.watch').length, 2);
});

test('lock: a beat with edge lock at once, paused polls that post nothing, then unlock seen by the poll resumes', async () => {
  let locked = false;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked })) } });
  t.sampler.agentd(true);
  await t.second();
  locked = true;
  await t.edge('lock');
  assert.deepEqual(t.pauses, [true]);
  assert.equal(t.sampler.systemPaused, true);
  assert.equal(t.posts.length, 2);
  assert.equal(t.posts[1]!.edge, 'lock');
  assert.equal(t.posts[1]!.locked, true);
  await t.second();
  assert.equal(t.posts.length, 2);
  assert.deepEqual(t.requests.at(-1), ['attention.sample', { signals_only: true, include_media: false }]);
  t.advance(5000);
  locked = false;
  await t.second();
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.at(-1)!.edge, 'unlock');
  assert.equal(t.posts.at(-1)!.locked, false);
});

test('a lock seen by both the event and the beat\'s own read goes out once (PresenceEdges.debounce)', async () => {
  let locked = false;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked })) } });
  t.sampler.agentd(true);
  await t.second();
  locked = true;
  await t.edge('lock');
  assert.deepEqual(t.posts.map((p) => p.edge), [undefined, 'lock']);
});

test('display sleep and wake are sent as sleep and wake with asleep set', async () => {
  const t = setup();
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  assert.equal(t.posts.at(-1)!.edge, 'sleep');
  assert.equal(t.posts.at(-1)!.asleep, true);
  assert.deepEqual(t.pauses, [true]);
  await t.edge('sleep');
  assert.equal(t.posts.length, 2);
  t.advance(3000);
  await t.edge('wake');
  assert.equal(t.posts.length, 2);
  await t.edge('display_wake');
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.at(-1)!.edge, 'wake');
  assert.equal(t.posts.at(-1)!.asleep, false);
});

test('a helper that comes back means the machine is awake: a sleep whose wake was lost with the old helper ends', async () => {
  const t = setup();
  t.sampler.helper(true);
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  await t.edge('sleep');
  assert.equal(t.sampler.systemPaused, true);
  t.sampler.helper(false);
  t.advance(3000);
  t.sampler.helper(true);
  await settle(20);
  assert.equal(t.sampler.systemPaused, false);
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.at(-1)!.edge, 'wake');
  assert.equal(t.posts.at(-1)!.asleep, false);
});

test('a helper that comes back keeps a lock: only the poll ends it', async () => {
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked: true })) } });
  t.sampler.helper(true);
  t.sampler.agentd(true);
  await t.edge('lock');
  t.sampler.helper(false);
  t.sampler.helper(true);
  await settle(20);
  assert.equal(t.sampler.systemPaused, true);
  assert.deepEqual(t.pauses, [true]);
});

test('a lock whose unlock was lost ends at the first poll, made 2 s or more after the lock, that reads unlocked', async () => {
  const t = setup();
  t.sampler.agentd(true);
  await t.second();
  await t.edge('lock');
  await t.second();
  assert.deepEqual(t.pauses, [true], 'the read right after the lock does not overrule it');
  t.advance(14_000);
  await t.second();
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.at(-1)!.edge, 'unlock');
  assert.ok(t.logs.includes('ATTENTION pause cleared reason=poll_unlocked'), t.logs.join('\n'));
});

test('a lock the poll reads while paused for the display is recorded: the display wake alone does not resume', async () => {
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked: true })) } });
  await t.edge('display_sleep');
  t.sampler.agentd(true);
  t.advance(15_000);
  await t.second();
  await t.edge('display_wake');
  assert.equal(t.sampler.systemPaused, true);
});

test('the helper\'s unlock and then a late powerMonitor lock: the poll that reads unlocked resumes', async () => {
  let locked = false;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked })) } });
  t.sampler.agentd(true);
  await t.second();
  locked = true;
  await t.edge('lock');
  t.advance(60_000);
  locked = false;
  await t.edge('unlock');
  t.sampler.setSystemLock(true);
  await settle(20);
  assert.equal(t.sampler.systemPaused, true);
  t.advance(15_000);
  await t.second();
  assert.equal(t.sampler.systemPaused, false);
  assert.deepEqual(t.pauses, [true, false, true, false]);
});

test('a display sleep whose wake was lost ends once the helper\'s idle time drops (input); while it only grows she stays paused', async () => {
  let idle = 600;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ idle_s: idle })) } });
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  for (let i = 0; i < 3; i++) {
    idle += 15;
    t.advance(14_000);
    await t.second();
  }
  assert.equal(t.sampler.systemPaused, true);
  idle = 2;
  t.advance(14_000);
  await t.second();
  assert.equal(t.sampler.systemPaused, false);
  assert.equal(t.posts.at(-1)!.edge, 'wake');
  assert.equal(t.posts.at(-1)!.asleep, false);
  assert.ok(t.logs.includes('ATTENTION pause cleared reason=input'), t.logs.join('\n'));
});

test('an idle reading the helper could not take is no input: the display sleep stays', async () => {
  let idle: number | null = 600;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ idle_s: idle })) } });
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  for (const next of [615, null, 645]) {
    idle = next;
    t.advance(14_000);
    await t.second();
  }
  assert.equal(t.sampler.systemPaused, true);
  assert.deepEqual(t.pauses, [true]);
});

test('a sample without idle_s or with a null one goes to agentd as idle_s null, not 0', async () => {
  const missing = sampleResult();
  delete missing.idle_s;
  let reply = missing;
  const t = setup({ helper: { 'attention.sample': () => ok(reply) } });
  t.sampler.agentd(true);
  await t.second();
  assert.equal(t.coarse.at(-1)!.idle_s, null);
  assert.equal(t.posts.at(-1)!.idle_s, null);
  assert.equal(t.samples.at(-1)!.idleSeconds, null);
  reply = sampleResult({ idle_s: null });
  await t.second();
  assert.equal(t.coarse.at(-1)!.idle_s, null);
  assert.equal(t.posts.at(-1)!.idle_s, null);
});

test('a powerMonitor suspend that arrives after the helper\'s wake ends once the helper sees input', async () => {
  let idle = 5;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ idle_s: idle })) } });
  t.sampler.agentd(true);
  await t.second();
  await t.edge('sleep');
  t.advance(3000);
  await t.edge('wake');
  t.sampler.setSystemSleep(true);
  await settle(20);
  idle = 20;
  t.advance(14_000);
  await t.second();
  assert.equal(t.sampler.systemPaused, true);
  idle = 1;
  t.advance(14_000);
  await t.second();
  assert.equal(t.sampler.systemPaused, false);
});

test('input at the lock screen ends no lock the poll still reads', async () => {
  let idle = 600;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked: true, idle_s: idle })) } });
  t.sampler.agentd(true);
  await t.edge('lock');
  await t.edge('display_sleep');
  for (const next of [615, 2, 17, 1]) {
    idle = next;
    t.advance(14_000);
    await t.second();
  }
  assert.equal(t.sampler.systemPaused, true);
  assert.deepEqual(t.pauses, [true]);
});

test('while agentd is down a paused sampler still polls: a lost unlock ends without agentd, and nothing is posted', async () => {
  const t = setup();
  await t.edge('lock');
  t.advance(15_000);
  await t.second();
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.length + t.coarse.length, 0);
});

test('agentd that restarts while the screen is locked records the lock its first beat reads', async () => {
  let locked = false;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked })) } });
  t.sampler.agentd(true);
  await t.second();
  t.sampler.agentd(false);
  locked = true;
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(t.pauses, [true]);
  assert.equal(t.sampler.systemPaused, true);
});

test('each pause change is logged with its cause and source', async () => {
  const t = setup();
  t.sampler.agentd(true);
  await t.second();
  t.sampler.setSystemLock(true);
  t.sampler.setSystemLock(false);
  await t.edge('display_sleep');
  t.advance(3000);
  await t.edge('display_wake');
  t.sampler.setSystemSleep(true);
  t.sampler.setSystemSleep(false);
  await settle(20);
  assert.deepEqual(t.logs.filter((l) => l.startsWith('ATTENTION paused=')), [
    'ATTENTION paused=true cause=lock by=power', 'ATTENTION paused=false cause=unlock by=power',
    'ATTENTION paused=true cause=display_sleep by=helper', 'ATTENTION paused=false cause=display_wake by=helper',
    'ATTENTION paused=true cause=sleep by=power', 'ATTENTION paused=false cause=wake by=power',
  ]);
});

test('edges while agentd is down send nothing, but the pause still applies', async () => {
  const t = setup();
  await t.edge('lock');
  assert.deepEqual(t.pauses, [true]);
  assert.equal(t.posts.length, 0);
  await t.edge('unlock');
  assert.deepEqual(t.pauses, [true, false]);
});

test('an edge during a beat in flight goes out right after it', async () => {
  const first = later<number>();
  let n = 0;
  const t = setup({ post: () => (n++ === 0 ? first.promise : Promise.resolve(200)) });
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  assert.equal(t.posts.length, 1);
  first.resolve(200);
  await settle(20);
  assert.equal(t.posts.length, 2);
  assert.equal(t.posts[1]!.edge, 'sleep');
});

test('stopping drops the edges not yet sent', async () => {
  const first = later<number>();
  let n = 0;
  const t = setup({ post: () => (n++ === 0 ? first.promise : Promise.resolve(200)) });
  t.sampler.agentd(true);
  await t.second();
  await t.edge('display_sleep');
  t.sampler.agentd(false);
  first.resolve(200);
  await settle(20);
  assert.equal(t.posts.length, 1);
  assert.equal(t.coarse.length, 2);
});

test('Safari and Chrome are asked for their tab; another app is not', async () => {
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Secret tab' } } });
  const t = setup({ helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: null, incognito: true }) } });
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(t.requests.find(([op]) => op === 'browser.front_tab'), ['browser.front_tab', { app_id: 'com.google.Chrome' }]);
  assert.equal((t.posts[0]!.front as Record<string, unknown>).title, null);
  assert.equal(t.samples.at(-1)!.frontIncognito, true);
  const other = setup();
  other.sampler.agentd(true);
  await other.second();
  assert.equal(other.ops().includes('browser.front_tab'), false);
});

test('a browser in front whose Automation grant is undecided has the helper ask once for it; a refused one is not asked', async () => {
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'A tab' } } });
  const t = setup({ helper: { 'attention.sample': ok(chrome), 'browser.front_tab': err('automation_undetermined'),
    'permissions.request': ok({ state: 'notDetermined' }) } });
  t.sampler.agentd(true);
  await t.second();
  await t.second();
  assert.deepEqual(t.requests.filter(([op]) => op === 'permissions.request'), [['permissions.request', { kind: 'browserAutomation' }]]);
  const refused = setup({ helper: { 'attention.sample': ok(chrome), 'browser.front_tab': err('automation_denied') } });
  refused.sampler.agentd(true);
  await refused.second();
  assert.equal(refused.ops().includes('permissions.request'), false);
});

test('fullscreen, the last sample and the system pause are readable; onSample sees each beat', async () => {
  const full = sampleResult({ front: { pid: 7, name: 'Keynote', app_id: 'com.apple.iWork.Keynote', window: { window_id: 3, pid: 7, bounds: { x: 0, y: 0, width: 1440, height: 900 } } } });
  const t = setup({ helper: { 'attention.sample': ok(full) } });
  assert.equal(t.sampler.frontFullscreen, false);
  t.sampler.agentd(true);
  await t.second();
  assert.equal(t.sampler.frontFullscreen, true);
  assert.equal(t.posts[0]!.fullscreen, true);
  assert.equal(t.samples.length, 2);
  assert.equal(t.sampler.lastSample, t.samples[1]);
  assert.equal(t.sampler.systemPaused, false);
});

test('a front app playing video reads its AX video rect for the reflex, in AppKit points', async () => {
  const t = setup({ helper: { 'attention.sample': ok(sampleResult({ video_pids: [702] })), 'ax.video_rect': ok({ rect: { x: 10, y: 20, width: 300, height: 200 } }) } });
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.video_rect'), ['ax.video_rect', { pid: 702 }]);
  assert.deepEqual(t.sampler.reflex, { kind: 'video', rect: { x: 10, y: 680, width: 300, height: 200 } });
  assert.equal(t.posts[0]!.front_video, true);
});

test('screen awareness on: each beat goes to both /context/attention and /user/coarse', async () => {
  const t = setup();
  t.sampler.agentd(true);
  await t.second();
  await t.second();
  assert.equal(t.posts.length, 2);
  assert.equal(t.coarse.length, 3);
  assert.equal('front' in t.coarse[0]!, false);
  assert.equal(t.coarse[0]!.locked, false);
});

test('screen awareness off: no titles, no browser tab, no audio app ids, and each beat goes to /user/coarse only', async () => {
  const chrome = sampleResult({ mic_active: true,
    front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 } } },
    audio_clients: [{ pid: 8, app_id: 'us.zoom.xos', name: 'zoom.us', running_input: true, running_output: null }] });
  const t = setup({ aware: false, helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: 'bank.example', incognito: false }) } });
  t.sampler.agentd(true);
  await t.second();
  await t.second();
  assert.deepEqual(t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p),
    [{ include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true },
      { include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true }]);
  assert.equal(t.ops().includes('browser.front_tab'), false);
  assert.equal(t.posts.length, 0);
  assert.equal(t.coarse.length, 2);
  assert.equal(t.coarse[0]!.mic_active, true);
});

test('while agentd\'s answer says paused: no titles, no browser tab, no audio app ids and no /context/attention; /user/coarse each beat', async () => {
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome',
    window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Bank' } } });
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }),
    helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: 'bank.example', incognito: false }) } });
  const titles = () => t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p.include_titles);
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual([titles(), t.posts.length, t.coarse.length], [[false, true], 1, 2]);
  paused = true;
  await t.second();
  assert.equal(t.sampler.user.paused, true);
  const tabs = t.ops().filter((op) => op === 'browser.front_tab').length;
  t.sampler.refresh();
  await t.debounce();
  await t.second();
  assert.deepEqual(titles().slice(3), [false, false]);
  assert.equal(t.ops().filter((op) => op === 'browser.front_tab').length, tabs);
  assert.deepEqual([t.posts.length, t.coarse.length], [2, 5]);
  paused = false;
  await t.second();
  await t.second();
  assert.deepEqual(titles().slice(5), [false, true]);
  assert.deepEqual([t.posts.length, t.coarse.length], [3, 7]);
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'Bank');
  t.sampler.agentd(false);
});

test('frontNow while agentd\'s answer says paused: one sample without titles; no beat, watch, post or reading follows', async () => {
  const t = setup({ answer: () => ({ ...LOCKED, paused: true }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  t.sampler.agentd(true);
  await t.second();
  await t.debounce();
  assert.equal(t.sampler.reading, false);
  const before = t.requests.length, last = t.sampler.lastSample, counts = [t.posts.length, t.coarse.length, t.samples.length];
  assert.deepEqual(await t.sampler.frontNow(), { pid: 702, windowId: 640 });
  await t.debounce();
  assert.deepEqual(t.requests.slice(before), [['attention.sample', { signals_only: false, include_titles: false, include_input: false,
    include_audio: false, include_media: false }]]);
  assert.deepEqual([t.posts.length, t.coarse.length, t.samples.length], counts);
  assert.equal(t.sampler.lastSample, last);
  assert.equal(t.sampler.reading, false);
  t.helper['attention.sample'] = err('unavailable');
  assert.equal(await t.sampler.frontNow(), null);
  t.helper['attention.sample'] = ok(sampleResult({ front: null }));
  assert.equal(await t.sampler.frontNow(), null);
  t.sampler.agentd(false);
});

test('an edge stays pending until a coarse POST that carried it succeeded', async () => {
  let fail = false;
  const t = setup({ postCoarse: async () => (fail ? 0 : 200) });
  t.sampler.agentd(true);
  await t.second();
  fail = true;
  await t.edge('display_sleep');
  fail = false;
  t.advance(3000);
  await t.edge('display_wake');
  assert.deepEqual(t.coarse.map((b) => b.edge), [null, null, 'sleep', 'sleep', 'wake']);
  assert.deepEqual(t.posts.slice(0, 3).map((p) => p.edge), [undefined, 'sleep', 'wake']);
});

test('user is the last /user/coarse answer; before one, after a failed or malformed one and once agentd stops, present and normal', async () => {
  let status = 200;
  let answer: unknown = LOCKED;
  const t = setup({ postCoarse: async () => status, answer: () => answer });
  assert.deepEqual(NO_ANSWER, { presence: 'present', stage: 'normal', doing: 'idle', absence: null, revision: 0, typing: false, paused: false });
  assert.deepEqual(t.sampler.user, NO_ANSWER);
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(t.sampler.user, LOCKED);
  status = 503;
  await t.second();
  assert.deepEqual(t.sampler.user, NO_ANSWER);
  status = 200;
  for (const [i, bad] of [{ ...LOCKED, typing: null }, { ...LOCKED, paused: 'yes' }, { ...LOCKED, paused: undefined }, { ...LOCKED, absence: { id: 1, since: 0 } }, { presence: 'present' }, null].entries()) {
    answer = bad;
    await t.second();
    // From the third failure in a row on, reading stops.
    assert.deepEqual(t.sampler.user, { ...NO_ANSWER, paused: i >= 1 }, JSON.stringify(bad));
  }
  answer = { ...LOCKED, presence: 'present', stage: 'engaged', absence: null, revision: 3, paused: true };
  await t.second();
  assert.deepEqual(t.sampler.user, answer);
  assert.equal(t.coarse.length, 10, 'one POST a beat and the read after the first answer, no other request');
  t.sampler.agentd(false);
  assert.deepEqual(t.sampler.user, NO_ANSWER);
});

test('a failed or malformed coarse answer keeps the last answer\'s paused; before the first answer it is false', async () => {
  let status = 0;
  let answer: unknown = { ...LOCKED, paused: true };
  const t = setup({ postCoarse: async () => status, answer: () => answer });
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(t.sampler.user, NO_ANSWER);
  status = 200;
  await t.second();
  assert.equal(t.sampler.user.paused, true);
  status = 503;
  await t.second();
  assert.deepEqual(t.sampler.user, { ...NO_ANSWER, paused: true });
  status = 200;
  answer = { presence: 'present' };
  await t.second();
  assert.deepEqual(t.sampler.user, { ...NO_ANSWER, paused: true });
  answer = LOCKED;
  await t.second();
  assert.deepEqual(t.sampler.user, LOCKED);
  t.sampler.agentd(false);
});

test('a pause the shell sees stops reading at once; the answer to a beat sent before it does not resume reading, the next does', async () => {
  let held: ReturnType<typeof later<number>> | null = null;
  const t = setup({ postCoarse: () => held?.promise ?? Promise.resolve(200),
    helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual([t.sampler.reading, watches()], [true, [702]]);
  held = later<number>();
  const inFlight = held;
  await t.second();
  t.sampler.pauseIntake();
  await settle(5);
  assert.deepEqual([t.sampler.reading, t.sampler.user.paused, watches()], [false, true, [702, null]]);
  held = null;
  inFlight.resolve(200);
  await settle(5);
  assert.equal(t.sampler.reading, false);
  await t.second();
  assert.equal(t.sampler.reading, true);
  t.sampler.agentd(false);
});

test('three failed coarse answers in a row stop reading until agentd answers again', async () => {
  let status = 200;
  const t = setup({ postCoarse: async () => status });
  t.sampler.agentd(true);
  await t.second();
  assert.equal(t.sampler.reading, true);
  status = 503;
  await t.second();
  await t.second();
  assert.equal(t.sampler.reading, true);
  await t.second();
  assert.equal(t.sampler.reading, false);
  status = 200;
  await t.second();
  assert.equal(t.sampler.reading, true);
  t.sampler.agentd(false);
});

test('while agentd\'s answer says paused the attention watch is off; once it is not, the next full sample watches again', async () => {
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(watches(), [702]);
  paused = true;
  await t.second();
  assert.deepEqual(watches(), [702, null]);
  t.sampler.refresh();
  await t.debounce();
  await t.second();
  assert.deepEqual(watches(), [702, null]);
  paused = false;
  await t.second();
  await t.debounce();
  assert.deepEqual(watches(), [702, null, 702]);
  t.sampler.agentd(false);
});

test('after agentd restarts nothing reads titles or installs an AX watch until its answer says it is not paused', async () => {
  let paused = true;
  const t = setup({ answer: () => ({ ...LOCKED, paused }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const titles = () => t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p.include_titles);
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.second();
  assert.equal(t.sampler.user.paused, true);
  t.sampler.agentd(false);
  t.sampler.agentd(true);
  await t.axWatch.set('activity', { pid: 702, notifications: ['value'], readValue: true, onNotification: () => {} });
  await t.debounce();
  await t.second();
  assert.ok(titles().length >= 3);
  assert.deepEqual([titles().filter((x) => x !== false), watches(), t.posts.length], [[], [], 0]);
  paused = false;
  await t.second();
  await t.debounce();
  assert.equal(titles().at(-1), true);
  assert.deepEqual(watches(), [702]);
  t.sampler.agentd(false);
});

test('the pause stops the whole ax.watch: another subscriber\'s value-reading watch is not installed in its place, and comes back after', async () => {
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p);
  t.sampler.agentd(true);
  await t.second();
  await t.axWatch.set('activity', { pid: 702, notifications: ['value'], readValue: true, readSelectedText: true, onNotification: () => {} });
  const before = watches().length;
  paused = true;
  await t.second();
  t.sampler.refresh();
  await t.debounce();
  await t.second();
  assert.deepEqual(watches().slice(before).map((p) => [p.pid, p.read_value]), [[null, undefined]]);
  paused = false;
  await t.second();
  await t.debounce();
  assert.deepEqual(watches().slice(before).map((p) => [p.pid, p.read_value]), [[null, undefined], [702, true]]);
  t.sampler.agentd(false);
});

test('a pause after the helper restarted stops the watch the supervisor gave the new helper back', async () => {
  const t = setup({ helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.second();
  assert.deepEqual(watches(), [702]);
  t.axWatch.helper(false);
  t.sampler.helper(false);
  t.axWatch.helper(true);
  t.sampler.helper(true);
  t.sampler.pauseIntake();
  await settle(5);
  assert.deepEqual(watches(), [702, null]);
  t.sampler.agentd(false);
});

test('screen awareness off: the log gets no coarse values, only a failed coarse beat\'s code', async () => {
  const full = sampleResult({ camera_active: true, mic_active: true, focus_window_role: 'AXWindow', focus_window_subrole: 'AXStandardWindow',
    front: { pid: 7, name: 'Keynote', app_id: 'com.apple.iWork.Keynote', window: { window_id: 3, pid: 7, bounds: { x: 0, y: 0, width: 1440, height: 900 } } } });
  let status = 200;
  const t = setup({ aware: false, helper: { 'attention.sample': ok(full) }, postCoarse: async () => status });
  t.sampler.agentd(true);
  await t.second();
  status = 503;
  await t.second();
  await t.second();
  assert.deepEqual(t.logs, ['ATTENTION coarse failed code=503']);
  assert.ok(t.logs.every((l) => !/fullscreen|camera|mic|speaking/.test(l)));
});

test('BlacklistFile: none, invalid JSON, or non-object JSON fails closed; cache invalidates on (ino, size, mtimeNs)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attention-blacklist-'));
  try {
    const path = join(dir, 'blacklist.json');
    const file = new BlacklistFile(path);
    assert.deepEqual(file.rules(), EMPTY_BLACKLIST);
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'deny', incognito: true, bundle_ids: ['a'] }));
    utimesSync(path, 1000, 1000);
    assert.equal(file.rules().mode, 'deny');
    assert.equal(file.rules().incognito, true);
    // Malformed JSON fails closed (empty allow list) instead of keeping stale deny rules.
    writeFileSync(path, '{"incognito": fal');
    utimesSync(path, 2000, 2000);
    assert.deepEqual(file.rules(), EMPTY_BLACKLIST);
    // Valid file recovers immediately.
    writeFileSync(path, JSON.stringify({ mode: 'deny', incognito: false }));
    utimesSync(path, 3000, 3000);
    assert.equal(file.rules().mode, 'deny');
    assert.equal(file.rules().incognito, false);
    // Non-object JSON also fails closed.
    writeFileSync(path, '["not", "an", "object"]');
    utimesSync(path, 3000, 3000);
    assert.deepEqual(file.rules(), EMPTY_BLACKLIST);
    // Same mtimeNs with changed size invalidates the cache and reloads.
    writeFileSync(path, JSON.stringify({ mode: 'deny', incognito: false, bundle_ids: ['b'] }));
    utimesSync(path, 4000, 4000);
    assert.equal(file.rules().bundles.has('b'), true);
    writeFileSync(path, JSON.stringify({ mode: 'deny', incognito: false, bundle_ids: ['b', 'c'] }));
    utimesSync(path, 4000, 4000);
    assert.equal(file.rules().bundles.has('c'), true);
    rmSync(path);
    assert.deepEqual(file.rules(), EMPTY_BLACKLIST);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace events refresh the full window snapshot; quiet beats query signals only', async () => {
  const t = setup({
    helper: { 'workspace.watch': ok({ watching: true }), 'attention.sample': (p) => ok(p.signals_only ? sampleResult({ front: null }) : sampleResult()) },
  });
  const queries = () => t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p.signals_only);
  t.sampler.agentd(true);
  try {
    await t.debounce();
    assert.deepEqual(queries(), [false, false]);
    await t.second();
    await t.second();
    assert.deepEqual(queries(), [false, false, true, true]);
    assert.equal(t.samples.at(-1)?.front?.windowId, 640);
    t.sampler.event('workspace.changed', { reason: 'front_app', front_pid: 702 });
    t.sampler.event('workspace.changed', { reason: 'geometry', front_pid: 702 });
    await t.debounce();
    assert.deepEqual(queries(), [false, false, true, true, false]);
  } finally {
    t.sampler.agentd(false);
  }
});

test('a window event between media samples judges screen capture by when the reused indicator was read', async () => {
  let mic = true;
  const t = setup({
    helper: { 'attention.sample': (p) => ok(sampleResult({
      ts: t.now() / 1000,
      mic_active: p.include_media ? mic : null,
      capture_indicator: p.include_media ? true : null,
    })) },
  });
  t.sampler.agentd(true);
  try {
    await t.second();
    mic = false;
    await t.second();
    assert.equal(t.samples.at(-1)?.screenCaptured, null, 'the indicator still lingers from the mic');
    t.advance(2100);
    t.sampler.event('workspace.changed', { reason: 'geometry', front_pid: 702 });
    await t.debounce();
    assert.equal(t.samples.at(-1)?.screenCaptured, null, 'the reused indicator is as old as its media sample');
    await t.second();
    assert.equal(t.samples.at(-1)?.screenCaptured, true);
  } finally {
    t.sampler.agentd(false);
  }
});

test('window events reuse recent device data and never carry GPU activity across a front process change', async () => {
  let front = sampleResult().front as Record<string, unknown>;
  const t = setup({
    helper: { 'attention.sample': (p) => ok(sampleResult({
      front: p.signals_only ? null : front,
      camera_active: p.include_media ? true : null,
      front_gpu_busy: p.include_media ? 0.4 : null,
    })) },
  });
  const probes = () => t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p.include_media);
  t.sampler.agentd(true);
  try {
    await t.debounce();
    assert.deepEqual(probes(), [true, false]);
    t.sampler.event('workspace.changed', { reason: 'geometry', front_pid: 702 });
    await t.debounce();
    assert.equal(t.samples.at(-1)?.frontGpu, 0.4);
    front = { ...front, pid: 703, window: { ...(front.window as object), pid: 703 } };
    t.sampler.event('workspace.changed', { reason: 'front_app', front_pid: 703 });
    await t.debounce();
    assert.equal(t.samples.at(-1)?.cameraActive, true);
    assert.equal(t.samples.at(-1)?.frontGpu, null);
    assert.deepEqual(probes(), [true, false, false, false]);
    await t.second();
    assert.deepEqual(probes(), [true, false, false, false, true]);
    assert.equal(t.samples.at(-1)?.frontGpu, 0.4);
    t.advance(4001);
    t.sampler.event('workspace.changed', { reason: 'geometry', front_pid: 703 });
    await t.debounce();
    assert.equal(t.samples.at(-1)?.cameraActive, null);
    assert.deepEqual(probes(), [true, false, false, false, true, false]);
  } finally {
    t.sampler.agentd(false);
  }
});
