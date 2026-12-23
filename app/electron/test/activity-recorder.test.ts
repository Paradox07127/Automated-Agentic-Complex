// The activity loop (src/main/activity/): its attach, notification handling, batches and
// failure paths, on a fake platform helper, a fake agentd and a fake clock. Nothing here watches the real system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActivityEvent, ActivityPolicy } from '../src/common/activity.ts';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { ActivityRecorder, type ActivityPorts } from '../src/main/activity/recorder.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const TEXTEDIT = { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' };
const UNWATCH = { pid: null, notifications: [] };
const frontOf = (front: Record<string, unknown> | null) => ok({ ts: 0, locked: false, front: front && { ...front, window: null } });

/** The helper's `ax_element` of TextEdit's text area. */
const element = (over: Record<string, unknown> = {}) => ({
  role: 'AXTextArea', subrole: null, label: 'Body', value_length: 10, window_title: 'notes.txt',
  doc: '/Users/u/notes.txt', ...over,
});

function sample(over: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null },
    frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false,
    fullscreen: false, cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null,
    frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null, ...over,
  };
}

function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { helper?: Record<string, Answer>; post?: () => Promise<number>; policy?: ActivityPolicy; blacklist?: BlacklistRules } = {}) {
  let clock = 1_763_539_200_000;
  let fire: (() => void) | null = null;
  let policy = o.policy ?? { allowTypedText: false, senseCounts: true, redact: true };
  let intakePaused = false;
  const requests: [string, Record<string, unknown>][] = [];
  const posts: ActivityEvent[][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = {
    'attention.sample': frontOf(TEXTEDIT), 'workspace.watch': (p) => ok({ watching: p.enabled }),
    'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }),
    ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    const a = helper[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const workspace = new WorkspaceWatch({ request });
  const axWatch = new AxWatchMux({ request });
  const ports: ActivityPorts = {
    helper: { request },
    workspace,
    axWatch,
    post: async (body) => { posts.push(body.events); return o.post ? o.post() : 200; },
    blacklist: () => o.blacklist ?? NO_RULES,
    policy: () => policy,
    intakePaused: () => intakePaused,
    ownPids: () => [4000],
    now: () => clock,
    every: (_ms, fn) => { fire = fn; return () => { fire = null; }; },
    log: (line) => logs.push(line),
  };
  const recorder = new ActivityRecorder(ports);
  return {
    recorder, requests, posts, logs, workspace, axWatch,
    set policy(p: ActivityPolicy) { policy = p; },
    set intakePaused(p: boolean) { intakePaused = p; },
    async start() { recorder.update(sample()); recorder.start(); await settle(20); },
    /** Half-second ticks for `seconds`. */
    async run(seconds: number) { for (let i = 0; i < seconds * 2; i += 1) { clock += 500; fire?.(); await settle(20); } },
    notify(notification: string, el: unknown = element(), pid = 702, over: Record<string, unknown> = {}) {
      axWatch.event('ax.notification', { pid, notification, element: el, ...over });
    },
    watches: () => requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p),
    kinds: () => posts.flat().map((e) => e.kind),
  };
}

test('nothing is recorded while the sample is locked or asleep, nothing posted before a sample', async () => {
  const t = setup();
  t.recorder.start();
  await settle(20);
  t.notify('focus');
  await t.run(6);
  assert.equal(t.posts.length, 0);
  t.recorder.update(sample({ locked: true }));
  t.notify('focus', element({ label: 'Locked' }));
  await t.run(6);
  assert.equal(t.posts.length, 0);
  t.recorder.update(sample({ asleep: true }));
  await t.run(6);
  assert.equal(t.posts.length, 0);
  t.recorder.update(sample());
  await t.run(0.5);
  assert.deepEqual(t.posts.flat().map((e) => [e.kind, e.label]), [['app', null], ['focus', 'Body']]);
});

test('the typed and the selected text are read and sent only with share_typed_text on; a change of the switch watches again', async () => {
  const t = setup();
  await t.start();
  const type = async (text: string) => {
    t.notify('value', element({ value_length: text.length, value: text }));
    t.notify('selection', element({ selected_text: text }));
    await t.run(6);
  };
  t.notify('focus');
  await type('secret');
  assert.equal(t.watches().at(-1)!.read_value, undefined);
  assert.ok(!JSON.stringify(t.posts).includes('secret'));
  t.policy = { allowTypedText: true, senseCounts: true, redact: false };
  await t.run(0.5);
  assert.deepEqual([t.watches().at(-1)!.read_value, t.watches().at(-1)!.read_selected_text], [true, true]);
  await type('hello');
  assert.deepEqual(t.posts.flat().filter((e) => e.value !== null).map((e) => [e.kind, e.value]), [['selection', 'hello'], ['value', 'hello']]);
});

test('a value or selection change whose source_key is not the element last focused is dropped', async () => {
  const t = setup({ policy: { allowTypedText: true, senseCounts: true, redact: false } });
  await t.start();
  const keyed = (over: Record<string, unknown> = {}) => element({ element_key: 'a81f3c', ...over });
  t.notify('focus', keyed());
  t.notify('value', keyed({ value_length: 29 }), 702, { source_key: '5d02e1' });
  t.notify('selection', keyed({ selected_text: 'milk' }), 702, { source_key: '5d02e1' });
  await t.run(5);
  assert.deepEqual(t.kinds(), ['app', 'focus']);
});

test('what was gathered before a pause, seen at a tick, begun and ended between two, or while stopped, is never posted; the watch is off meanwhile', async () => {
  for (const how of ['ticked', 'between ticks', 'stopped'] as const) {
    let status = 503;
    const t = setup({ post: async () => status });
    await t.start();
    t.notify('focus', element({ label: 'Before' }));
    await t.run(5);
    t.notify('focus', element({ label: 'Before too' }));
    const pause = (on: boolean) => { t.intakePaused = on; t.axWatch.pause(on); };
    if (how === 'stopped') t.recorder.stop();
    pause(true);
    if (how === 'ticked') {
      await t.run(0.5);
      assert.deepEqual(t.watches().at(-1), UNWATCH);
    }
    pause(false);
    if (how === 'stopped') t.recorder.start();
    status = 200;
    t.posts.length = 0;
    await t.run(1);
    t.notify('focus', element({ label: 'After' }));
    await t.run(6);
    const labels = t.posts.flat().map((e) => e.label);
    assert.ok(!labels.some((l) => String(l).startsWith('Before')) && labels.includes('After'), `${how}: ${labels}`);
  }
});

test('a notification that comes while intakePaused says paused is not gathered, though no tick sees the pause', async () => {
  const t = setup();
  await t.start();
  t.notify('focus');
  await t.run(5);
  // Only the port: the shared watch's pause count, which the next tick would also drop it by, stays as it is.
  t.intakePaused = true;
  t.notify('focus', element({ label: 'DuringPause' }));
  t.intakePaused = false;
  await t.run(10);
  assert.deepEqual(t.posts.flat().map((e) => e.label), [null, 'Body']);
  t.intakePaused = true;
  await t.run(0.5);
  assert.deepEqual(t.watches().at(-1), UNWATCH, 'a tick that sees the pause drops the watch');
});

test('our own process, a blacklisted app or no front app is not watched', async () => {
  for (const [front, rules] of [[{ ...TEXTEDIT, pid: 4000 }, NO_RULES], [TEXTEDIT, parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] })],
    [null, NO_RULES]] as const) {
    const t = setup({ helper: { 'attention.sample': frontOf(front) }, blacklist: rules });
    await t.start();
    await t.run(5);
    assert.deepEqual(t.watches(), []);
    assert.equal(t.posts.length, 0);
  }
  const t = setup();
  await t.start();
  t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: null });
  await settle(20);
  assert.deepEqual(t.watches().at(-1), UNWATCH);
  t.notify('focus');
  await t.run(5);
  assert.deepEqual(t.kinds(), ['app']);
});

test('one post at a time; a failed batch goes back to the front and is sent again', async () => {
  const replies = [later<number>(), later<number>(), later<number>()];
  let n = 0;
  const t = setup({ post: () => replies[n++]!.promise });
  await t.start();
  await t.run(5);
  assert.equal(t.posts.length, 1);
  t.notify('focus');
  await t.run(10);
  assert.equal(t.posts.length, 1);
  replies[0]!.resolve(503);
  await settle(20);
  await t.run(5);
  assert.deepEqual(t.posts[1]!.map((e) => e.kind), ['app', 'focus']);
  replies[1]!.resolve(0);
  await settle(20);
  await t.run(5);
  assert.deepEqual(t.posts[2]!.map((e) => e.kind), ['app', 'focus']);
  replies[2]!.resolve(200);
  await settle(20);
  await t.run(10);
  assert.equal(t.posts.length, 3);
});

test('a batch on its way when a pause comes is not sent again after it, though its post failed', async () => {
  const sent = later<number>();
  let first = true;
  const t = setup({ post: () => (first ? (first = false, sent.promise) : Promise.resolve(200)) });
  await t.start();
  t.notify('focus', element({ label: 'Before' }));
  await t.run(5);
  assert.equal(t.posts.length, 1);
  t.intakePaused = true;
  await t.run(0.5);
  t.intakePaused = false;
  sent.resolve(503);
  await t.run(6);
  assert.ok(t.posts.length > 1 && !t.posts.slice(1).flat().some((e) => e.label === 'Before'));
});

test('a packaged app excluded by its program file name is not watched, and none of its events goes out', async () => {
  const appId = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
  const t = setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['notepad.exe'] }),
    helper: { 'attention.sample': ok({ front: { pid: 702, name: 'Notepad', app_id: appId, exe: 'Notepad.exe' } }) } });
  await t.start();
  t.notify('focus');
  await t.run(6);
  assert.deepEqual([t.watches().filter((w) => w.pid !== null), t.posts], [[], []]);
});
