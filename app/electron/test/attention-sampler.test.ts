// The attention loop (src/main/attention/): its beats, presence edges and failure paths, on a
// fake platform helper, a fake agentd and a fake clock. Nothing here samples the real system.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../src/common/attention.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { AttentionSampler, type AttentionPorts, NO_ANSWER } from '../src/main/attention/sampler.ts';
import { settle } from './wait.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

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
  aware?: boolean; sensing?: { input: boolean; redact: boolean }; blacklist?: BlacklistRules; nearClicks?: () => number | null } = {}) {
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
    nearClicks: o.nearClicks,
    now: () => clock,
    every: (ms, fn) => { interval = ms; fire = fn; return () => { fire = null; }; },
    after: (_ms, fn) => { timers.add(fn); return () => { timers.delete(fn); }; },
    log: (line) => logs.push(line),
    onSample: (s) => samples.push(s),
    onSystemPaused: (p) => pauses.push(p),
  };
  const sampler = new AttentionSampler(ports);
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

test('secure input the helper does not know is asked once more; only a known false sends the front window\'s title or reads as off', async () => {
  const wrong: string[] = [];
  for (const { answers, known } of SECURE_READINGS) {
    const next = secureAnswers(answers);
    // Only the titled beat follows the readings; the beat before it reads secure input.
    const t = setup({ helper: { 'attention.sample': (p) => ok(sampleResult({ secure_input: p.include_titles === true ? next() : true })) } });
    t.sampler.agentd(true);
    await t.second();
    const titled = t.posts.length === 1 && (t.posts[0]!.front as Record<string, unknown>).app === 'TextEdit';
    const left = t.posts.some((b) => 'title' in (b.front as Record<string, unknown>));
    if (!titled || left !== known || t.samples.some((s) => !s.secureInput) !== known) wrong.push(JSON.stringify(answers));
  }
  assert.deepEqual(wrong, [], `${wrong.length} of ${SECURE_READINGS.length} combinations`);
});

test('input counts start over when sense_input_counts is turned back on; while it stays on they add up', async () => {
  const run = async (turnOff: boolean) => {
    const sensing = { input: true, redact: true };
    let n = 0;
    let appId = 'com.apple.Safari';
    const t = setup({ sensing, helper: { 'attention.sample': () => {
      n += 1;
      const front = sampleResult().front as { window: object };
      // The helper's counters are system totals: they keep counting while the switch is off.
      return ok(sampleResult({ ts: 1763539200 + n, front: { ...front, app_id: appId, window: { ...front.window, app_id: appId } },
        input_counters: { keys: 100 * n, left_clicks: 10 * n, right_clicks: n, scrolls: 5 * n, moves: 50 * n }, input_idles: { key: 1, pointer: 1, scroll: 1, click: 1 } }));
    } } });
    t.sampler.agentd(true);
    await t.second();
    sensing.input = !turnOff;
    appId = 'com.apple.TextEdit';
    t.sampler.refresh();
    for (let i = 0; i < 3; i++) await t.second();
    sensing.input = true;
    await t.second();
    const last = t.samples.at(-1)!.input!;
    return { keys10s: last.keys10s, clicks10s: last.clicks10s, scrolls30s: last.scrolls30s, moves10s: last.moves10s, switches60s: last.switches60s };
  };
  assert.deepEqual(await run(true), { keys10s: 0, clicks10s: 0, scrolls30s: 0, moves10s: 0, switches60s: 0 });
  assert.deepEqual(await run(false), { keys10s: 500, clicks10s: 55, scrolls30s: 25, moves10s: 250, switches60s: 1 });
});

test('clicks near her while sense_input_counts was off are not counted once it is back on; while it stays on they are', async () => {
  const run = async (turnOff: boolean) => {
    const sensing = { input: true, redact: true };
    let n = 0;
    // The watcher counts clicks near her in its own 10 s window whatever the switch says.
    const t = setup({ sensing, nearClicks: () => 3, helper: { 'attention.sample': () => {
      n += 1;
      return ok(sampleResult({ ts: 1763539200 + n, input_counters: { keys: 0, left_clicks: 0, right_clicks: 0, scrolls: 0, moves: 0 },
        input_idles: { key: 1, pointer: 1, scroll: 1, click: 1 } }));
    } } });
    t.sampler.agentd(true);
    await t.second();
    sensing.input = !turnOff;
    for (let i = 0; i < 3; i++) await t.second();
    sensing.input = true;
    const seen: (number | null | undefined)[] = [];
    for (let i = 0; i < 11; i++) {
      await t.second();
      seen.push(t.samples.at(-1)!.input?.nearClicks10s);
    }
    return [seen[0], seen.at(-1)];
  };
  // Back on, the window still holds clicks from while it was off; a full window later it holds only clicks since.
  assert.deepEqual(await run(true), [null, 3]);
  assert.deepEqual(await run(false), [3, 3]);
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

test('a lock the poll reads while paused for the display is recorded: the display wake alone does not resume', async () => {
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ locked: true })) } });
  await t.edge('display_sleep');
  t.sampler.agentd(true);
  t.advance(15_000);
  await t.second();
  await t.edge('display_wake');
  assert.equal(t.sampler.systemPaused, true);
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

test('a browser tab answer counts only for the window it names: another window, null or none is unknown, and one kept for a window is not used for another', async () => {
  const chromeIn = (window_id: number) => sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome',
    window: { window_id, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
  const sent = (t: ReturnType<typeof setup>) => (t.posts.at(-1)!.front as Record<string, unknown>).url_host;
  for (const [named, host] of [[3, 'docs.example'], [4, undefined], [null, undefined], [undefined, undefined]] as const) {
    const t = setup({ helper: { 'attention.sample': ok(chromeIn(3)),
      'browser.front_tab': ok({ url_host: 'docs.example', incognito: false, ...named === undefined ? {} : { window_id: named } }) } });
    t.sampler.agentd(true);
    await t.second();
    assert.equal(sent(t), host, `window_id ${named}`);
    t.sampler.agentd(false);
  }
  let window = 3;
  const t = setup({ helper: { 'attention.sample': () => ok(chromeIn(window)),
    'browser.front_tab': () => ok({ url_host: window === 3 ? 'docs.example' : 'mail.example', incognito: false, window_id: window }) } });
  t.sampler.agentd(true);
  await t.second();
  assert.equal(sent(t), 'docs.example');
  window = 4;
  // A wake reads the windows again and keeps the tab answer.
  await t.edge('display_sleep');
  await t.edge('display_wake');
  assert.equal(t.ops().filter((op) => op === 'browser.front_tab').length, 2);
  assert.equal(sent(t), 'mail.example');
  t.sampler.agentd(false);
});

test('a title notification naming the focused window title already read reads nothing again; a new title, a window change or no title reads the window at once', async () => {
  let title = 'notes.txt';
  const front = () => ({ pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', focused_window_title: title,
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title, app_name: 'TextEdit', app_id: 'com.apple.TextEdit' } });
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ front: front() })), 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  const full = () => t.requests.filter(([op, p]) => op === 'attention.sample' && p.signals_only === false).length;
  const notify = async (notification: string, window: unknown) => {
    t.axWatch.event('ax.notification', { pid: 702, notification, element: null, window });
    await t.debounce();
  };
  t.sampler.agentd(true);
  await t.second();
  const read = full();
  for (let i = 0; i < 10; i += 1) await notify('title', { title: 'notes.txt', doc: null });
  await t.second();
  assert.equal(full(), read, 'the same title reads nothing again');
  title = 'notes 2.txt';
  await notify('title', { title, doc: null });
  assert.equal(full(), read + 1);
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'notes 2.txt');
  await notify('window', { title, doc: null });
  assert.equal(full(), read + 2, 'a window change reads it again');
  await notify('title', null);
  assert.equal(full(), read + 3, 'no title read is not the same title');
  t.sampler.agentd(false);
});

test('a title notification in a browser asks for its tab again even under the same window title', async () => {
  let host = 'docs.example';
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
    window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
  const t = setup({ helper: { 'attention.sample': ok(chrome), 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }),
    'browser.front_tab': () => ok({ url_host: host, incognito: false, window_id: 3 }) } });
  t.sampler.agentd(true);
  await t.second();
  const tabs = t.ops().filter((op) => op === 'browser.front_tab').length;
  host = 'bank.example';
  t.axWatch.event('ax.notification', { pid: 9, notification: 'title', element: null, window: { title: 'Docs', doc: null } });
  await t.debounce();
  assert.equal(t.ops().filter((op) => op === 'browser.front_tab').length, tabs + 1);
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).url_host, 'bank.example');
  t.sampler.agentd(false);
});

test('a title notification of an empty AX title reads the window again: the title sent is then the window\'s own, which can change under it', async () => {
  let title = 'Inbox';
  const front = () => ({ pid: 702, name: 'Mail', app_id: 'com.apple.mail', focused_window_title: '',
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title, app_name: 'Mail', app_id: 'com.apple.mail' } });
  const t = setup({ helper: { 'attention.sample': () => ok(sampleResult({ front: front() })), 'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }) } });
  t.sampler.agentd(true);
  await t.second();
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'Inbox');
  title = 'Statement from the bank';
  t.axWatch.event('ax.notification', { pid: 702, notification: 'title', element: null, window: { title: '', doc: null } });
  await t.debounce();
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'Statement from the bank');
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
  await t.second();
  const asked = tabs();
  host = 'bank.example';
  await t.second();
  assert.equal(t.requests.at(-1)![1].signals_only, true);
  assert.deepEqual([tabs(), sent()], [asked, 'docs.example']);
  t.advance(5000);
  await t.second();
  assert.deepEqual([tabs(), sent()], [asked + 1, 'bank.example']);
  t.sampler.agentd(false);
});

test('a packaged app excluded by its program file name, or whose program file is not known, is hidden in /context/attention; another one is not', async () => {
  const appId = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
  const notepad = sampleResult({ front: { pid: 31, name: 'Notepad', app_id: appId,
    window: { window_id: 5, pid: 31, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'secret.txt', app_name: 'Notepad', app_id: appId } } });
  const running = (path: string) => ok({ apps: [{ pid: 31, name: 'Notepad', app_id: appId, path, launched_at: 1, regular: true }] });
  const exe = 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2410.21.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe';
  for (const [bundles, apps, hidden] of [
    [['notepad.exe'], running(exe), true],
    [['wordpad.exe'], running(exe), false],
    [[], running(exe), false],
    [[], err('unsupported'), true],
    [[], running('C:\\Program Files\\WindowsApps\\Notepad'), true],
  ] as const) {
    const t = setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: bundles }), helper: { 'attention.sample': ok(notepad), 'apps.running': apps } });
    t.sampler.agentd(true);
    await t.second();
    await t.second();
    const at = `${JSON.stringify(bundles)} ${JSON.stringify(apps)}`;
    assert.ok(t.posts.length >= 2, at);
    assert.deepEqual(t.posts.map((b) => b.front), t.posts.map(() => (hidden ? { app: '<hidden>' } : { app: 'Notepad', bundle_id: appId })), at);
    t.sampler.agentd(false);
  }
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
  const window = { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Bank' };
  const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', window } });
  let paused = false;
  const t = setup({ answer: () => ({ ...LOCKED, paused }),
    helper: { 'attention.sample': ok(chrome), 'browser.front_tab': ok({ url_host: 'bank.example', incognito: false, window_id: window.window_id }) } });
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

test('a pause the shell sees after a beat\'s titled sample went out and before it came back drops that beat; a beat after agentd resumes sends titles again', async () => {
  let held: ReturnType<typeof later<FakeAnswer>> | null = null;
  const t = setup({ helper: { 'attention.sample': (p) => (p.include_titles === true && held ? held.promise : ok(sampleResult())) } });
  t.sampler.agentd(true);
  await t.second();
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
  await t.second();
  await t.second();
  assert.equal((t.posts.at(-1)!.front as Record<string, unknown>).title, 'notes.txt');
  assert.ok(t.posts.length > posts);
  t.sampler.agentd(false);
});

test('a pause the shell sees before agentd\'s first answer: that answer, to a beat sent before it, does not start reading; the next does', async () => {
  let held: ReturnType<typeof later<number>> | null = later<number>();
  const first = held;
  const t = setup({ postCoarse: () => held?.promise ?? Promise.resolve(200) });
  t.sampler.agentd(true);
  await t.second();
  assert.equal(t.coarse.length, 1);
  t.sampler.pauseIntake();
  held = null;
  first.resolve(200);
  await settle(20);
  assert.equal(t.sampler.reading, false);
  assert.equal(t.requests.some(([op, p]) => op === 'attention.sample' && p.include_titles === true), false);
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
  status = 0;
  await t.second();
  assert.deepEqual(t.logs, ['ATTENTION coarse failed code=503', 'ATTENTION coarse failed code=0 (agentd unreachable)']);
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

test('VERIFY pause at each await of a beat: the titled beat is dropped, and an immediate resume does not send the old one', async () => {
  const appId = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
  const cases: [string, Record<string, unknown>, string][] = [
    ['browser.front_tab', { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
      window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } }, 'browser.front_tab'],
    ['apps.running', { pid: 31, name: 'Notepad', app_id: appId,
      window: { window_id: 5, pid: 31, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'secret.txt', app_name: 'Notepad', app_id: appId } }, 'apps.running'],
  ];
  for (const [name, front, op] of cases) {
    let held: ReturnType<typeof later<FakeAnswer>> | null = null;
    const answer = op === 'browser.front_tab' ? ok({ url_host: 'docs.example', incognito: false, window_id: 3 })
      : err('unsupported'); // never cached, so each beat asks again
    const t = setup({ helper: { 'attention.sample': ok(sampleResult({ front })), [op]: () => held ? held.promise : answer } });
    t.sampler.agentd(true);
    await t.second();
    const posts = t.posts.length;
    held = later<FakeAnswer>();
    const inFlight = held;
    t.advance(6000);
    t.sampler.refresh();
    await t.debounce();
    assert.equal(t.ops().at(-1), op, `${name} is out`);
    t.sampler.pauseIntake();
    held = null;
    inFlight.resolve(answer);
    await settle(20);
    assert.equal(t.posts.length, posts, `${name}: nothing from the beat sampled before the pause`);
    await t.second();
    assert.equal(t.posts.length, posts, `${name}: the beat after the pause, sent while paused, posts no attention`);
    t.sampler.agentd(false);
  }
});

test('VERIFY incognito: a deny-mode blacklist.json that does not say incognito still hides an incognito window in /context/attention', async () => {
  for (const incognito of [true, false]) {
    const chrome = sampleResult({ front: { pid: 9, name: 'Google Chrome', app_id: 'com.google.Chrome', focused_window_title: 'Docs',
      window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Docs' } } });
    const t = setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: [] }), helper: { 'attention.sample': ok(chrome),
      'browser.front_tab': ok({ url_host: 'private.example', incognito, window_id: 3 }) } });
    t.sampler.agentd(true);
    await t.second();
    const front = t.posts.at(-1)!.front as Record<string, unknown>;
    assert.deepEqual(incognito ? front : front.url_host, incognito ? { app: '<hidden>' } : 'private.example', String(incognito));
    t.sampler.agentd(false);
  }
});
