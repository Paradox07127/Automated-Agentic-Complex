// The attention loop (src/main/attention/): its beats, presence edges and failure paths, on a
// fake platform helper, a fake agentd and a fake clock. Nothing here samples the real system.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type BlacklistRules, HIDE_ALL, parseBlacklist } from '../src/common/attention.ts';
import { err, type FakeAnswer, ok, SECURE_READINGS, secureAnswers } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { AttentionSampler, type AttentionPorts, NO_ANSWER } from '../src/main/attention/sampler.ts';
import { settle } from './wait.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({});

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

/** `attention.sample`: TextEdit in front on a 1440×900 display. */
function sampleResult(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: 1763539200, idle_s: 1, locked: false, secure_input: false,
    front: {
      pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit',
      window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
    },
    mouse_window: null, focus_role: null, focus_window_role: null,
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

/** What is read of C6 `fixtures/user-coarse-reply.json`. */
const LOCKED = { presence: 'locked', doing: 'away', absence: { id: '1795280400000-1', since: 1795280400 }, paused: false };

/** `posts`: the beats with a `window` part, its fields among theirs. `post` gives the status, `answer` the body of a 200 (LOCKED when absent). */
function setup(o: { helper?: Record<string, Answer>; post?: () => Promise<number>; answer?: () => unknown;
  aware?: boolean; hidden?: () => boolean; sensesInput?: () => boolean; blacklist?: BlacklistRules; ownCaptureRecent?: () => boolean } = {}) {
  let clock = 1_763_539_200_000;
  let fire: (() => void) | null = null, interval = 0;
  const timers = new Set<() => void>();
  const requests: [string, Record<string, unknown>][] = [];
  const posts: Record<string, unknown>[] = [];
  const coarse: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const samples: AttentionSample[] = [], fresh: boolean[] = [];
  const pauses: boolean[] = [];
  const intakes: boolean[] = [];
  const helper: Record<string, Answer> = {
    'attention.sample': ok(sampleResult()), 'screens.list': SCREENS, 'presence.watch': (p) => ok({ watching: p.enabled }),
    ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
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
    post: async (body) => {
      coarse.push(body);
      if (body.window) posts.push({ ...body, ...body.window as Record<string, unknown> });
      const status = o.post ? await o.post() : 200;
      return { status, body: status === 200 ? (o.answer ? o.answer() : LOCKED) : null };
    },
    aware: () => o.aware ?? true,
    hidden: o.hidden ?? (() => false),
    blacklist: () => o.blacklist ?? NO_RULES,
    sensesInput: o.sensesInput ?? (() => true),
    ownPids: () => [4000],
    userSpeaking: () => null,
    ownCaptureRecent: o.ownCaptureRecent ?? (() => false),
    now: () => clock,
    every: (ms, fn) => { [fire, interval] = [fn, ms]; return () => { fire = null; }; },
    after: (_ms, fn) => { timers.add(fn); return () => { timers.delete(fn); }; },
    log: (line) => logs.push(line),
    onSample: (s, news) => { samples.push(s); fresh.push(news); },
    onIntake: (on) => intakes.push(on),
    onSystemPaused: (p) => pauses.push(p),
  };
  const sampler = new AttentionSampler(ports);
  return {
    sampler, helper, requests, posts, coarse, logs, samples, fresh, pauses, intakes, axWatch: ports.axWatch,
    /** The sampler's timer runs out. */
    async beat() { clock += interval; fire?.(); await settle(20); },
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

test('an app that comes to the front before its window opens has the window by the next beat', async () => {
  let front: Record<string, unknown> = { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', window: null };
  const t = setup({ aware: false, helper: { 'attention.sample': (p) => ok(sampleResult(p.signals_only ? { front: null } : { front })) } });
  t.sampler.agentd(true);
  await t.debounce();
  // The first answer has the window read once more.
  await t.beat();
  await t.debounce();
  assert.equal(t.sampler.lastSample?.front?.windowId, null);
  t.fresh.length = 0;
  await t.beat();
  assert.deepEqual(t.fresh, [false], 'still none: nothing new to read by');
  front = sampleResult().front as Record<string, unknown>;
  await t.beat();
  assert.equal(t.sampler.lastSample?.front?.windowId, 640);
  const reads = t.requests.length;
  await t.beat();
  assert.equal(t.requests.slice(reads).find(([op]) => op === 'attention.sample')?.[1].signals_only, true);
});

test('secure input the helper does not know is asked once more; only a known false sends the front window\'s title or reads as off', async () => {
  const wrong: string[] = [];
  for (const { answers, known } of SECURE_READINGS) {
    const next = secureAnswers(answers);
    // Only the titled beat follows the readings; the beat before it reads secure input.
    const t = setup({ helper: { 'attention.sample': (p) => ok(sampleResult({ secure_input: p.include_titles === true ? next() : true })) } });
    t.sampler.agentd(true);
    await t.beat();
    const titled = t.posts.length === 1 && (t.posts[0]!.front as Record<string, unknown>).app === 'TextEdit';
    const left = t.posts.some((b) => 'title' in (b.front as Record<string, unknown>));
    const asked = t.requests.filter(([op, p]) => op === 'attention.sample' && p.include_titles === true).length;
    if (!titled || left !== known || t.samples.some((s) => !s.secureInput) !== known || asked !== (answers[0] === null ? 2 : 1)) wrong.push(JSON.stringify(answers));
  }
  assert.deepEqual(wrong, [], `${wrong.length} of ${SECURE_READINGS.length} combinations`);
});

test('input counts start over when sense_input_counts is turned back on; while it stays on they add up', async () => {
  const run = async (turnOff: boolean) => {
    let senses = true;
    let n = 0;
    let appId = 'com.apple.Safari';
    const t = setup({ sensesInput: () => senses, helper: { 'attention.sample': () => {
      n += 1;
      const front = sampleResult().front as { window: object };
      // The helper's counters are system totals: they keep counting while the switch is off.
      return ok(sampleResult({ ts: 1763539200 + n, front: { ...front, app_id: appId, window: { ...front.window, app_id: appId } },
        input_counters: { keys: 100 * n, left_clicks: 10 * n, right_clicks: n, scrolls: 5 * n, moves: 50 * n }, input_idles: { key: 1, pointer: 1, scroll: 1, click: 1 } }));
    } } });
    t.sampler.agentd(true);
    await t.beat();
    senses = !turnOff;
    appId = 'com.apple.TextEdit';
    t.sampler.refresh();
    for (let i = 0; i < 3; i++) await t.beat();
    assert.equal('input' in t.coarse.at(-1)!, !turnOff, 'no counts leave while it is off');
    senses = true;
    await t.beat();
    const last = t.samples.at(-1)!.input!;
    return { keys10s: last.keys10s, switches60s: last.switches60s };
  };
  assert.deepEqual(await run(true), { keys10s: 0, switches60s: 0 });
  assert.deepEqual(await run(false), { keys10s: 500, switches60s: 1 });
});

test('lock: a beat with edge lock at once, paused polls that post nothing, then unlock seen by the poll resumes', async () => {
  let locked = false;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked })) } });
  t.sampler.agentd(true);
  await t.beat();
  locked = true;
  await t.edge('lock');
  assert.deepEqual(t.pauses, [true]);
  assert.equal(t.sampler.systemPaused, true);
  assert.equal(t.posts.length, 2);
  assert.equal(t.posts[1]!.edge, 'lock');
  assert.equal(t.posts[1]!.locked, true);
  await t.beat();
  assert.equal(t.posts.length, 2);
  assert.deepEqual(t.requests.at(-1), ['attention.sample', { signals_only: true, include_media: false }]);
  t.advance(5000);
  locked = false;
  await t.beat();
  assert.deepEqual(t.pauses, [true, false]);
  assert.equal(t.posts.at(-1)!.edge, 'unlock');
  assert.equal(t.posts.at(-1)!.locked, false);
});

test('a lock that comes while a beat is out, and one whose beat failed, still reach agentd', async () => {
  for (const status of [200, 503]) {
    let held: ReturnType<typeof later<number>> | null = later<number>();
    const first = held;
    const t = setup({ post: () => held?.promise ?? Promise.resolve(200) });
    t.sampler.agentd(true);
    await settle(20);
    await t.debounce();
    await t.edge('lock');
    held = null;
    first.resolve(status);
    await settle(20);
    assert.deepEqual(t.coarse.slice(0, 2).map((b) => b.edge), [null, 'lock'], String(status));
    t.sampler.agentd(false);
  }
  // The beat in flight is stale, by a change of window before the lock.
  let sampled: ReturnType<typeof later<FakeAnswer>> | null = null;
  const stale = setup({ helper: { 'attention.sample': () => sampled?.promise ?? ok(sampleResult()) } });
  stale.sampler.agentd(true);
  await stale.beat();
  await stale.debounce();
  sampled = later<FakeAnswer>();
  const out = sampled;
  void stale.beat();
  await settle(20);
  stale.sampler.refresh();
  await stale.edge('lock');
  sampled = null;
  out.resolve(ok(sampleResult()));
  await settle(20);
  assert.equal(stale.coarse.at(-1)!.edge, 'lock');
  const beats = stale.coarse.length;
  await stale.debounce();
  assert.equal(stale.coarse.length, beats, 'no beat of the window change while locked');
  stale.sampler.agentd(false);
  const t = setup({ post: async () => (t.coarse.length === 1 ? 503 : 200) });
  t.sampler.agentd(true);
  t.sampler.event('presence.edge', { edge: 'unlock' });
  await settle(20);
  await t.beat();
  assert.deepEqual(t.coarse.slice(0, 2).map((b) => b.edge), ['unlock', 'unlock']);
  t.sampler.agentd(false);
});

test('a display sleep whose wake was lost ends once the helper\'s idle time drops (input); while it only grows she stays paused', async () => {
  let idle = 600;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ idle_s: idle })) } });
  t.sampler.agentd(true);
  await t.beat();
  await t.edge('display_sleep');
  for (let i = 0; i < 3; i++) {
    idle += 15;
    t.advance(14_000);
    await t.beat();
  }
  assert.equal(t.sampler.systemPaused, true);
  idle = 2;
  t.advance(14_000);
  await t.beat();
  assert.equal(t.sampler.systemPaused, false);
  assert.equal(t.posts.at(-1)!.edge, 'wake');
  assert.equal(t.posts.at(-1)!.asleep, false);
  assert.ok(t.logs.includes('ATTENTION pause cleared reason=input'), t.logs.join('\n'));
});

test('a browser tab answer counts only for the window it names: another window, null or none is unknown, and one kept for a window is not used for another', async () => {
  const chromeIn = (window_id: number) => sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome',
    window: { window_id, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
  const sent = (t: ReturnType<typeof setup>) => (t.posts.at(-1)!.front as Record<string, unknown>).url_host;
  for (const [named, host] of [[3, 'docs.example'], [4, undefined], [null, undefined], [undefined, undefined]] as const) {
    const t = setup({ helper: { 'attention.sample': ok(chromeIn(3)),
      'browser.front_tab': ok({ url_host: 'docs.example', incognito: false, ...named === undefined ? {} : { window_id: named } }) } });
    t.sampler.agentd(true);
    await t.beat();
    assert.equal(sent(t), host, `window_id ${named}`);
    t.sampler.agentd(false);
  }
  let window = 3;
  const t = setup({ helper: { 'attention.sample': () => ok(chromeIn(window)),
    'browser.front_tab': () => ok({ url_host: window === 3 ? 'docs.example' : 'mail.example', incognito: false, window_id: window }) } });
  t.sampler.agentd(true);
  await t.beat();
  assert.equal(sent(t), 'docs.example');
  window = 4;
  // A wake reads the windows again and keeps the tab answer.
  await t.edge('display_sleep');
  await t.edge('display_wake');
  assert.equal(t.ops().filter((op) => op === 'browser.front_tab').length, 2);
  assert.equal(sent(t), 'mail.example');
  t.sampler.agentd(false);
});

test('a resume while the display is still asleep keeps her paused until the display wakes; without a display edge it ends the pause', async () => {
  const t = setup();
  t.sampler.agentd(true);
  await t.edge('display_sleep');
  t.sampler.setSystemSleep(true);
  t.sampler.setSystemSleep(false);
  assert.equal(t.sampler.systemPaused, true);
  await t.edge('display_wake');
  assert.equal(t.sampler.systemPaused, false);
  t.sampler.setSystemSleep(true);
  assert.equal(t.sampler.systemPaused, true);
  t.sampler.setSystemSleep(false);
  assert.equal(t.sampler.systemPaused, false);
  t.sampler.agentd(false);
});

test('a browser tab answer kept over 5 s is asked again on a beat that reads no window; a younger one is not', async () => {
  let host = 'docs.example';
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
    window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
  const t = setup({ helper: { 'attention.sample': ok(chrome), 'browser.front_tab': () => ok({ url_host: host, incognito: false, window_id: 3 }) } });
  const tabs = () => t.ops().filter((op) => op === 'browser.front_tab').length;
  const sent = () => (t.posts.at(-1)!.front as Record<string, unknown>).url_host;
  t.sampler.agentd(true);
  await t.beat();
  const asked = tabs();
  host = 'bank.example';
  await t.beat();
  assert.equal(t.requests.at(-1)![1].signals_only, true);
  assert.deepEqual([tabs(), sent()], [asked, 'docs.example']);
  t.advance(5000);
  await t.beat();
  assert.deepEqual([tabs(), sent()], [asked + 1, 'bank.example']);
  // So is one the browser did not give, or gave for a private window.
  for (const answer of [err('timeout'), ok({ url_host: null, incognito: true, window_id: 3 })]) {
    t.helper['browser.front_tab'] = answer;
    t.advance(5000);
    await t.beat();
    assert.notEqual(sent(), 'bank.example');
    t.helper['browser.front_tab'] = ok({ url_host: 'bank.example', incognito: false, window_id: 3 });
    t.advance(5000);
    await t.beat();
    assert.equal(sent(), 'bank.example');
  }
  t.sampler.agentd(false);
});

test('a packaged app excluded by its program file name, or whose program file is not known, is hidden in the beat; another one is not', async () => {
  const appId = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
  const notepad = (exe: string | null) => sampleResult({ front: { pid: 31, name: 'Notepad', app_id: appId, exe,
    window: { window_id: 5, pid: 31, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'secret.txt', app_name: 'Notepad', app_id: appId, exe } } });
  for (const [bundles, exe, hidden] of [
    [['notepad.exe'], 'Notepad.exe', true],
    [['wordpad.exe'], 'Notepad.exe', false],
    [[], null, true],
  ] as const) {
    const t = setup({ blacklist: parseBlacklist({ bundle_ids: bundles }), helper: { 'attention.sample': ok(notepad(exe)) } });
    t.sampler.agentd(true);
    await t.beat();
    await t.beat();
    const at = `${JSON.stringify(bundles)} ${exe}`;
    assert.ok(t.posts.length >= 2, at);
    assert.deepEqual(t.posts.map((b) => b.front), t.posts.map(() => (hidden ? { app: '<hidden>' } : { app: 'Notepad', bundle_id: `${appId}|notepad.exe`, pid: 31, window_id: 5, title: 'secret.txt', url_host: null })), at);
    t.sampler.agentd(false);
  }
});

test('a front Safari window is asked for no page and brings no permission request', async () => {
  const safari = { pid: 611, name: 'Safari', app_id: 'com.apple.Safari', focused_window_title: 'Docs',
    window: { window_id: 812, pid: 611, bounds: { x: 0, y: 25, width: 1440, height: 875 }, title: 'Docs' } };
  const t = setup({ helper: { 'attention.sample': ok(sampleResult({ front: safari })), 'browser.front_tab': err('automation_undetermined') } });
  t.sampler.agentd(true);
  await t.beat();
  await t.beat();
  assert.deepEqual(t.posts.at(-1)!.front, { app: 'Safari', bundle_id: 'com.apple.Safari' });
  assert.deepEqual(t.requests.filter(([op]) => op === 'browser.front_tab' || op === 'permissions.request'), []);
  t.sampler.agentd(false);
});

test('screen awareness off: no titles, no browser tab, no audio app ids, and no beat has a window part', async () => {
  const chrome = sampleResult({ mic_active: true,
    front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 } } },
    audio_clients: [{ pid: 8, app_id: 'us.zoom.xos', name: 'zoom.us', running_input: true, running_output: null }] });
  const t = setup({ aware: false, helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: 'bank.example', incognito: false }) } });
  t.sampler.agentd(true);
  await t.beat();
  await t.beat();
  assert.deepEqual(t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p),
    [{ include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true },
      { include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true }]);
  assert.equal(t.ops().includes('browser.front_tab'), false);
  assert.equal(t.posts.length, 0);
  assert.equal(t.coarse.length, 2);
  assert.equal(t.coarse[0]!.mic_active, true);
});

test('a call in a browser counts as one after 5 minutes though our own microphone is open, and is known to record at once', async () => {
  const start = 1763539200;
  let at = 0, call = true;
  const client = (pid: number, app_id: string, running_input: boolean) => ({ pid, app_id, name: app_id, running_input, running_output: true });
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ ts: start + at, mic_active: null,
    audio_clients: [client(4000, 'helper', true), client(9, 'com.google.Chrome', call)] })) } });
  t.sampler.agentd(true);
  await t.beat();
  assert.deepEqual([t.sampler.othersRecord, t.sampler.checkedAt], [true, start * 1000 + 2000]);
  for (at = 9; at < 300; at += 10) await t.beat();
  assert.equal(t.coarse.at(-1)!.mic_active, false);
  at = 300;
  await t.beat();
  assert.equal(t.coarse.at(-1)!.mic_active, true);
  call = false;
  await t.beat();
  assert.deepEqual([t.coarse.at(-1)!.mic_active, t.sampler.othersRecord], [null, false]);
});

test('voice input that plays no sound is no call however long it has the microphone', async () => {
  const start = 1763539200;
  let at = 0;
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ ts: start + at, mic_active: true, audio_clients: [
    { pid: 9, app_id: 'com.example.dictation', name: 'Dictation', running_input: true, running_output: false },
    { pid: 10, app_id: 'com.apple.Music', name: 'Music', running_input: false, running_output: true }] })) } });
  t.sampler.agentd(true);
  await t.beat();
  at = 900;
  await t.beat();
  assert.deepEqual([t.coarse.at(-1)!.mic_active, t.sampler.othersRecord], [false, true]);
});

test('a microphone read counts from when it was asked for, not from its answer', async () => {
  let answered = () => {};
  const t = setup({ helper: { 'attention.sample': () => new Promise((done) => { answered = () => done(ok(sampleResult())); }) } });
  t.sampler.agentd(true);
  await t.beat();
  t.advance(300);
  answered();
  await settle(20);
  assert.equal(t.sampler.checkedAt, 1_763_539_200_000 + 2000);
});

test('while agentd\'s answer says paused: no titles, no browser tab, no audio app ids and no window part; a beat each time', async () => {
  const window = { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Bank' };
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window } });
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }),
    helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: 'bank.example', incognito: false, window_id: window.window_id }) } });
  const titles = () => t.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p.include_titles);
  t.sampler.agentd(true);
  await t.beat();
  assert.deepEqual([titles(), t.posts.length, t.coarse.length], [[false, true], 1, 2]);
  paused = true;
  await t.beat();
  assert.equal(t.sampler.user.paused, true);
  const tabs = t.ops().filter((op) => op === 'browser.front_tab').length;
  t.sampler.refresh();
  await t.debounce();
  await t.beat();
  assert.deepEqual(titles().slice(3), [false, false]);
  assert.equal(t.ops().filter((op) => op === 'browser.front_tab').length, tabs);
  assert.deepEqual([t.posts.length, t.coarse.length], [2, 5]);
  paused = false;
  await t.beat();
  await t.beat();
  assert.deepEqual(titles().slice(5), [false, true]);
  assert.deepEqual([t.posts.length, t.coarse.length], [3, 7]);
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'Bank');
  t.sampler.agentd(false);
});

test('a failed or malformed coarse answer keeps the last answer\'s paused; before the first answer it is false', async () => {
  let status = 0;
  let answer: unknown = { ...LOCKED, paused: true };
  const t = setup({ post: async () => status, answer: () => answer });
  t.sampler.agentd(true);
  await t.beat();
  assert.deepEqual(t.sampler.user, NO_ANSWER);
  status = 200;
  await t.beat();
  assert.equal(t.sampler.user.paused, true);
  status = 503;
  await t.beat();
  assert.deepEqual(t.sampler.user, { ...NO_ANSWER, paused: true });
  status = 200;
  answer = { presence: 'present' };
  await t.beat();
  assert.deepEqual(t.sampler.user, { ...NO_ANSWER, paused: true });
  answer = LOCKED;
  await t.beat();
  assert.deepEqual(t.sampler.user, LOCKED);
  t.sampler.agentd(false);
});

test('a pause the shell sees stops reading at once; the answer to a beat sent before it does not resume reading, the next does', async () => {
  let held: ReturnType<typeof later<number>> | null = null;
  const t = setup({ post: () => held?.promise ?? Promise.resolve(200),
    helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.beat();
  assert.deepEqual([t.sampler.reading, watches()], [true, [702]]);
  held = later<number>();
  const inFlight = held;
  await t.beat();
  t.sampler.pauseIntake();
  await settle(5);
  assert.deepEqual([t.sampler.reading, t.sampler.user.paused, watches(), t.intakes], [false, true, [702, null], [true, false]]);
  held = null;
  inFlight.resolve(200);
  await settle(5);
  assert.equal(t.sampler.reading, false);
  await t.beat();
  assert.equal(t.sampler.reading, true);
  t.sampler.agentd(false);
});

test('a pause the shell sees after a beat\'s titled sample went out and before it came back drops that beat; a beat after agentd resumes sends titles again', async () => {
  let held: ReturnType<typeof later<FakeAnswer>> | null = null;
  const t = setup({ helper: { 'attention.sample': (p) => (p.include_titles === true && held ? held.promise : ok(sampleResult())) } });
  t.sampler.agentd(true);
  await t.beat();
  assert.equal(t.sampler.reading, true);
  const posts = t.posts.length, coarse = t.coarse.length;
  held = later<FakeAnswer>();
  const inFlight = held;
  t.sampler.refresh();
  await t.debounce();
  assert.equal(t.requests.at(-1)![1].include_titles, true, 'the titled sample is out');
  t.sampler.pauseIntake();
  held = null;
  inFlight.resolve(ok(sampleResult()));
  await settle(20);
  assert.deepEqual([t.posts.length, t.coarse.length], [posts, coarse], 'nothing is sent from the beat sampled before the pause');
  await t.beat();
  await t.beat();
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'notes.txt');
  assert.ok(t.posts.length > posts);
  t.sampler.agentd(false);
});

test('a pause while a beat is out: no title is asked for again and no browser for its page', async () => {
  let held: ReturnType<typeof later<FakeAnswer>> | null = null;
  const chrome = (secure_input: boolean | null) => ok(sampleResult({ secure_input, front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
    window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } }));
  const t = setup({ helper: { 'attention.sample': () => held?.promise ?? chrome(false), 'browser.front_tab': err('automation_undetermined') } });
  t.sampler.agentd(true);
  await t.beat();
  for (const secure of [null, false]) {
    await t.beat();
    held = later<FakeAnswer>();
    const inFlight = held;
    t.sampler.refresh();
    await t.debounce();
    const before = t.requests.length;
    t.sampler.pauseIntake();
    held = null;
    inFlight.resolve(chrome(secure));
    await settle(20);
    assert.deepEqual(t.requests.slice(before).filter(([op, p]) => op === 'browser.front_tab' || p.include_titles === true), [], String(secure));
  }
  t.sampler.agentd(false);
});

test('a display that changes while the displays are being read is read again', async () => {
  const wide = ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 900, height: 600 }, visible: { x: 0, y: 0, width: 900, height: 600 }, scale: 2, primary: true }] });
  const first = later<FakeAnswer>();
  const t = setup({ helper: { 'screens.list': () => first.promise,
    'attention.sample': ok(sampleResult({ front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit',
      window: { window_id: 640, pid: 702, bounds: { x: 0, y: 0, width: 900, height: 600 }, title: 'notes.txt' } } })) } });
  t.sampler.agentd(true);
  await t.debounce();
  t.sampler.event('workspace.changed', { reason: 'screens' });
  t.helper['screens.list'] = SCREENS;
  first.resolve(wide);
  await settle(20);
  await t.debounce();
  await t.beat();
  assert.equal(t.sampler.frontFullscreen, false);
  t.sampler.agentd(false);
});

test('a pause the shell sees before agentd\'s first answer: that answer, to a beat sent before it, does not start reading; the next does', async () => {
  let held: ReturnType<typeof later<number>> | null = later<number>();
  const first = held;
  const t = setup({ post: () => held?.promise ?? Promise.resolve(200) });
  t.sampler.agentd(true);
  await t.beat();
  assert.equal(t.coarse.length, 1);
  t.sampler.pauseIntake();
  held = null;
  first.resolve(200);
  await settle(20);
  assert.equal(t.sampler.reading, false);
  assert.equal(t.requests.some(([op, p]) => op === 'attention.sample' && p.include_titles === true), false);
  await t.beat();
  assert.equal(t.sampler.reading, true);
  t.sampler.agentd(false);
});

test('while she is hidden nothing is read, whatever agentd answers, and reading goes on once she is shown', async () => {
  let hidden = true;
  const t = setup({ hidden: () => hidden });
  const titled = () => t.requests.filter(([op, p]) => op === 'attention.sample' && p.include_titles === true).length;
  t.sampler.agentd(true);
  await t.beat();
  await t.beat();
  assert.deepEqual([t.sampler.user.paused, titled(), t.posts.length, t.intakes], [false, 0, 0, []]);
  hidden = false;
  t.sampler.refresh();
  await t.debounce();
  assert.deepEqual([titled(), t.posts.length, t.intakes], [1, 1, [true]]);
  hidden = true;
  t.sampler.refresh();
  assert.deepEqual(t.intakes, [true, false], 'at once');
  await t.debounce();
  assert.deepEqual([titled(), t.posts.length], [1, 1]);
  t.sampler.agentd(false);
});

test('three failed coarse answers in a row stop reading until agentd answers again', async () => {
  let status = 200;
  const t = setup({ post: async () => status });
  t.sampler.agentd(true);
  await t.beat();
  assert.equal(t.sampler.reading, true);
  status = 503;
  await t.beat();
  await t.beat();
  assert.equal(t.sampler.reading, true);
  await t.beat();
  assert.equal(t.sampler.reading, false);
  status = 200;
  await t.beat();
  assert.equal(t.sampler.reading, true);
  t.sampler.agentd(false);
});

test('the pause stops the whole ax.watch: another subscriber\'s value-reading watch is not installed in its place, and comes back after', async () => {
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p);
  t.sampler.agentd(true);
  await t.beat();
  await t.axWatch.set('typing', { pid: 702, notifications: ['value'], readValue: true, readSelectedText: true, onNotification: () => {} });
  const before = watches().length;
  paused = true;
  await t.beat();
  t.sampler.refresh();
  await t.debounce();
  await t.beat();
  assert.deepEqual(watches().slice(before).map((p) => [p.pid, p.read_value]), [[null, undefined]]);
  paused = false;
  await t.beat();
  await t.debounce();
  assert.deepEqual(watches().slice(before).map((p) => [p.pid, p.read_value]), [[null, undefined], [702, true]]);
  t.sampler.agentd(false);
});

test('a pause after the helper restarted stops the watch the supervisor gave the new helper back', async () => {
  const t = setup({ helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const watches = () => t.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  t.sampler.agentd(true);
  await t.beat();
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

test('BlacklistFile: a saved change applies at the next read; no file, invalid JSON or no object reads no window and has no entry of the user\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attention-blacklist-')), path = join(dir, 'blacklist.json');
  const built = { bundle_ids: ['com.tencent.xinWeChat'], app_names: ['微信'], domains: ['paypal.com'] };
  const mixed = { bundle_ids: ['com.tencent.xinWeChat', 'a'], app_names: ['微信', 'Notes'], domains: ['paypal.com', 'b.com'], titles: ['工资'] };
  const users = parseBlacklist({ bundle_ids: ['a'], app_names: ['Notes'], domains: ['b.com'], titles: ['工资'] });
  try {
    const file = new BlacklistFile(path);
    for (const [json, expected, own] of [[null, HIDE_ALL, NO_RULES], [JSON.stringify({ ...mixed, defaults_offered: built }), parseBlacklist(mixed), users],
      [JSON.stringify({ ...mixed, defaults_offered: built, user_added: { app_names: ['微信'], domains: ['paypal.com'] } }), parseBlacklist(mixed),
        parseBlacklist({ ...mixed, bundle_ids: ['a'] })],
      [JSON.stringify({ ...mixed, defaults_offered: built, mode: 'allow', title_patterns: ['\\d'] }), HIDE_ALL, users],
      ['{"mode": de', HIDE_ALL, NO_RULES], ['{"mode":"deny"}', NO_RULES, NO_RULES], ['["not an object"]', HIDE_ALL, NO_RULES],
      ['{"bundle_ids":["a",5]}', HIDE_ALL, NO_RULES]] as const) {
      if (json !== null) writeFileSync(path, json);
      assert.deepEqual([file.rules(), file.userEntries()], [expected, own], String(json));
      assert.equal(file.userEntries(), file.userEntries(), 'an unchanged file keeps the share\'s grant');
    }
    rmSync(path);
    assert.deepEqual([file.rules(), file.userEntries()], [HIDE_ALL, NO_RULES]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the title goes out as it is, and the exclusions are read at each beat', async () => {
  const front = sampleResult().front as { window: object };
  const o = { blacklist: NO_RULES, helper: { 'attention.sample': ok(sampleResult({ front: { ...front, window: { ...front.window, title: 'From a.b@example.com' } } })) } };
  const t = setup(o);
  t.sampler.agentd(true);
  await t.beat();
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'From a.b@example.com');
  o.blacklist = parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] });
  for (let s = 0; s < 5; s++) await t.beat();
  assert.deepEqual(t.posts.at(-1)!.front, { app: '<hidden>' });
});

test('incognito: an exclusion list with nothing on it still hides an incognito window in the beat', async () => {
  for (const incognito of [true, false]) {
    const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
      window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
    const t = setup({ blacklist: parseBlacklist({ bundle_ids: [] }), helper: { 'attention.sample': ok(chrome),
      'browser.front_tab': ok({ url_host: 'private.example', incognito, window_id: 3 }) } });
    t.sampler.agentd(true);
    await t.beat();
    const front = t.posts.at(-1)!.front as Record<string, unknown>;
    assert.deepEqual(incognito ? front : front.url_host, incognito ? { app: '<hidden>' } : 'private.example', String(incognito));
    t.sampler.agentd(false);
  }
});

test('the sample asks for titles only once agentd answered it is not paused, at once; input counts only while sense_input_counts is on', async () => {
  const on = setup();
  on.sampler.agentd(true);
  await on.beat();
  assert.deepEqual(on.requests.filter(([op]) => op === 'attention.sample').map(([, p]) => p),
    [{ include_titles: false, include_input: true, include_audio: true, signals_only: false, include_media: true },
      { include_titles: true, include_input: true, include_audio: false, signals_only: false, include_media: false }]);
  const off = setup({ sensesInput: () => false,
    helper: { 'attention.sample': ok(sampleResult({ audio_clients: [{ pid: 9, app_id: 'us.zoom.xos', name: 'zoom', running_input: true, running_output: null }] })) } });
  off.sampler.agentd(true);
  await off.beat();
  assert.deepEqual(off.requests.find(([op]) => op === 'attention.sample')![1],
    { include_titles: false, include_input: false, include_audio: true, signals_only: false, include_media: true });
  assert.equal('input' in off.posts[0]!, false);
});

test('frontNow while agentd\'s answer says paused: one sample without titles; no beat, watch, post or reading follows', async () => {
  const t = setup({ answer: () => ({ ...LOCKED, paused: true }), helper: { 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  t.sampler.agentd(true);
  await t.beat();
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

test('on Windows too, a video in front puts the reflex on the rect the helper finds, else on its window', async (t) => {
  const here = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', here));
  Object.defineProperty(process, 'platform', { ...here, value: 'win32' });
  for (const [rect, reflex] of [
    [{ x: 240, y: 220, width: 640, height: 360 }, { x: 240, y: 320, w: 640, h: 360 }],
    [null, { x: 200, y: 180, w: 900, h: 600 }],
  ] as const) {
    const s = setup({ helper: { 'attention.sample': ok(sampleResult({ video_pids: [702] })), 'ax.video_rect': ok({ rect }) } });
    s.sampler.agentd(true);
    await s.beat();
    assert.deepEqual(s.sampler.reflex, { kind: 'video', rect: reflex });
    s.sampler.agentd(false);
  }
});

test('while she is hidden nothing looks for the video in the front window, and the first beat she is shown again does', async () => {
  let hidden = true, hides = () => {};
  const t = setup({ hidden: () => hidden, helper: { 'attention.sample': ok(sampleResult({ video_pids: [702] })),
    'screens.list': () => { hides(); return SCREENS; }, 'ax.video_rect': ok({ rect: { x: 240, y: 220, width: 640, height: 360 } }) } });
  const looks = () => t.ops().filter((op) => op === 'ax.video_rect').length;
  t.sampler.agentd(true);
  await t.beat();
  t.sampler.refresh();
  await t.debounce();
  assert.equal(looks(), 0);
  hidden = false;
  t.sampler.refresh();
  await t.debounce();
  assert.deepEqual([looks(), t.sampler.reflex?.rect.w], [1, 640]);
  // Hidden while the beat reads the screens.
  hides = () => { hidden = true; };
  t.sampler.event('workspace.changed', { reason: 'screens' });
  await t.debounce();
  assert.deepEqual([hidden, looks()], [true, 1]);
  t.sampler.agentd(false);
});

test('scrolling in a page with a video refreshes the video rect without waiting for a window change', async () => {
  let scrolls = 3, rect = { x: 240, y: 220, width: 640, height: 360 };
  const t = setup({
    helper: {
      'attention.sample': (p) => ok(sampleResult({
        ...(p.signals_only ? { front: null } : {}),
        video_pids: [702],
        input_counters: { keys: 0, left_clicks: 0, right_clicks: 0, scrolls, moves: 0 },
        input_idles: { key: 10, pointer: 10, scroll: 1, click: 10 },
      })),
      'ax.video_rect': () => ok({ rect }),
    },
  });
  const looks = () => t.ops().filter((op) => op === 'ax.video_rect').length;
  t.sampler.agentd(true);
  await t.beat();
  const initial = looks();
  assert.equal(t.sampler.reflex?.rect.y, 320);
  await t.beat();
  assert.equal(looks(), initial, 'no scroll: video rect is not queried again');
  scrolls = 8;
  rect = { x: 240, y: 120, width: 640, height: 360 };
  await t.beat();
  assert.deepEqual([looks(), t.sampler.reflex?.rect.y], [initial + 1, 420]);
  t.sampler.agentd(false);
});

test('an indicator read while a capture of ours lit it tells of no one else\'s, also in a later beat that does not read it again', async () => {
  let own = true;
  const t = setup({ ownCaptureRecent: () => own, helper: { 'attention.sample': ok(sampleResult({ mic_active: false, camera_active: false, capture_indicator: true })) } });
  t.sampler.agentd(true);
  await t.beat();
  assert.deepEqual([t.samples.at(-1)!.screenCaptured, t.sampler.indicatorRead], [null, null]);
  own = false;
  t.sampler.refresh();
  await t.debounce();
  assert.equal(t.samples.at(-1)!.screenCaptured, null);
  await t.beat();
  assert.equal(t.samples.at(-1)!.screenCaptured, true);
  const read = t.sampler.indicatorRead;
  assert.notEqual(read, null);
  t.helper['attention.sample'] = ok(sampleResult({ capture_indicator: null }));
  await t.beat();
  assert.deepEqual([t.samples.at(-1)!.screenCaptured, t.sampler.indicatorRead], [null, read], 'one that cannot be read leaves the time of the last');
  t.sampler.agentd(false);
});
