// The activity loop (src/main/activity/): its attach, notification handling, batches and
// failure paths, on a fake platform helper, a fake agentd and a fake clock. Nothing here watches the real system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActivityPolicy } from '../src/common/activity.ts';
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
const NOTIFICATIONS = ['focus', 'selection', 'title', 'value', 'window'];
/** The shared `ax.watch` params ActivityRecorder.attach watches with. */
const watchOf = (pid: number, typed = false, manual = false) => ({ watch_id: 'shared', pid, notifications: NOTIFICATIONS,
  ...(typed && { read_selected_text: true, read_value: true }), ...(manual && { manual_accessibility: true }) });
const UNWATCH = { watch_id: 'shared', pid: null, notifications: [] };
const frontOf = (front: Record<string, unknown> | null) => ok({ ts: 0, locked: false, front: front && { ...front, window: null } });

/** The helper's `ax_element` of TextEdit's text area. */
const element = (over: Record<string, unknown> = {}) => ({
  role: 'AXTextArea', native_role: 'AXTextArea', subrole: null, label: 'Body', value_length: 10, window_title: 'notes.txt',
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
  const posts: Record<string, unknown>[][] = [];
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
    post: async (body) => { posts.push(body.events as Record<string, unknown>[]); return o.post ? o.post() : 200; },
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
    recorder, helper, requests, posts, logs, workspace, axWatch,
    get running() { return fire !== null; },
    get clock() { return clock; },
    advance(ms: number) { clock += ms; },
    set policy(p: ActivityPolicy) { policy = p; },
    set intakePaused(p: boolean) { intakePaused = p; },
    async start() { recorder.update(sample()); recorder.start(); await settle(20); },
    /** The helper's hello (true) or exit (false), to the mux and the recorder as index.ts sends it. */
    helperRunning(running: boolean) { axWatch.helper(running); recorder.helper(running); },
    /** Half-second ticks for `seconds`. */
    async run(seconds: number, turns = 20) { for (let i = 0; i < seconds * 2; i += 1) { clock += 500; fire?.(); await settle(turns); } },
    notify(notification: string, el: unknown = element(), pid = 702, more: Record<string, unknown> = {}) {
      axWatch.event('ax.notification', { watch_id: 'shared', pid, notification, element: el, ...more });
    },
    watches: () => requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p),
    kinds: () => posts.flat().map((e) => e.kind),
  };
}

test('notifications become focus, window and merged value events', async () => {
  const t = setup();
  await t.start();
  t.notify('focus');
  t.notify('title', element({ window_title: 'notes.txt — Edited' }));
  t.notify('value', element({ value_length: 11 }));
  t.notify('value', element({ value_length: 9 }));
  await t.run(5);
  const events = t.posts.flat();
  assert.deepEqual(events.map((e) => [e.kind, e.window]), [['app', null], ['focus', 'notes.txt'], ['window', 'notes.txt — Edited'], ['value', 'notes.txt — Edited']]);
  assert.deepEqual([events[3]!.value_len, events[3]!.shrink, events[3]!.edits, events[3]!.value], [9, 2, 2, null]);
});

test('the selected text is read only with share_typed_text on; a change of the switch watches again', async () => {
  const t = setup();
  await t.start();
  t.notify('focus');
  t.notify('selection', element({ selected_text: 'secret' }));
  await t.run(5);
  assert.deepEqual(t.kinds(), ['app', 'focus']);
  t.policy = { allowTypedText: true, senseCounts: true, redact: false };
  await t.run(0.5);
  assert.deepEqual(t.watches().at(-1), watchOf(702, true));
  t.notify('selection', element({ selected_text: 'hello' }));
  await t.run(5);
  const sel = t.posts.flat().find((e) => e.kind === 'selection')!;
  assert.deepEqual([sel.value, sel.value_len], ['hello', 5]);
});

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

// ---- Pauses, locks, the switch and share_typed_text in any order

/** mulberry32: fixed-seed randomness, so a failing seed replays the same steps. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** What held when something was gathered; `epoch` counts the pauses begun so far. */
interface Moment { paused: boolean; epoch: number; locked: boolean; running: boolean; typed: boolean }

/** Each step and the range a seed draws its weight from: pauses, locks and the switch end sooner than they begin, so
 *  batches are posted and fail between them. */
const STEPS: [string, number, number][] = [['tick', 60, 0], ['focus', 4, 4], ['value', 4, 4], ['selection', 2, 3], ['title', 2, 3],
  ['front', 2, 3], ['switch', 1, 2], ['typed', 1, 2], ['typed, selection', 1, 2], ['pause', 1, 1], ['lock', 1, 1], ['off', 1, 1],
  ['blink', 1, 2], ['resume', 8, 0], ['unlock', 8, 0], ['on', 8, 0], ['post 200', 1, 3], ['post 503', 1, 3], ['post 0', 1, 3]];
/** setImmediate turns after each step: the fake helper and agentd answer at once or when a step releases them. */
const TURNS = 3;

/** `steps` random steps from `seed`, then a last resume that must post again; returns each broken rule and the steps. */
async function pauseRun(seed: number, steps: number): Promise<{ broken: string[]; ops: string[] }> {
  const rand = mulberry32(seed);
  const weights = STEPS.map(([, low, spread]) => low + Math.floor(rand() * (spread + 1)));
  const total = weights.reduce((a, w) => a + w, 0);
  const next = (): string => {
    let r = Math.floor(rand() * total);
    for (let i = 0; ; i += 1) if ((r -= weights[i]!) < 0) return STEPS[i]![0];
  };
  const ops: string[] = [];
  const broken: string[] = [];
  const s = { paused: false, epoch: 0, locked: false, running: true, typed: false, pauseTicked: false };
  const moment = (): Moment => ({ ...s });
  const madeAt = new Map<number, Moment>();
  const values = new Map<number, Moment>();
  const selections = new Map<number, Moment>();
  const postedEdits = new Map<number, number>();
  // `watch`: the answer to an `ax.watch` that installs a watch.
  const held: { watch: boolean; release: () => void }[] = [];
  const replies: ((status: number) => void)[] = [];
  // Odd seeds hold the helper's answers until an 'answer' step.
  let hold = seed % 2 === 1;
  let autoPost = false;
  // The helper's watch as last asked for; set in the helper fake, which TypeScript does not follow.
  let installed = null as Record<string, unknown> | null;
  let length = 100;
  let n = 0;
  const flaw = (what: string) => broken.push(`step ${ops.length} ${ops.at(-1) ?? 'start'}: ${what}`);
  const answer = (a: FakeAnswer, watch = false): FakeAnswer | Promise<FakeAnswer> =>
    (hold ? new Promise((r) => held.push({ watch, release: () => r(a) })) : a);
  const madeAtTs = (ts: unknown) => madeAt.get(Math.round((ts as number) * 1000));
  // A value or selection is stamped with the tick that closed it, so it is known by its length, which no switch here clears.
  const born = (e: Record<string, unknown>) => (e.kind === 'value' ? values.get(e.value_len as number)
    : e.kind === 'selection' ? selections.get(e.value_len as number) : madeAtTs(e.ts));
  const clean = (m: Moment) => !m.paused && !m.locked && m.running && m.epoch === s.epoch;
  const t = setup({
    policy: { allowTypedText: false, senseCounts: true, redact: false },
    helper: {
      'attention.sample': () => {
        if (s.paused || !s.running) flaw('front app read while paused or off');
        return answer(frontOf(TEXTEDIT));
      },
      'ax.watch': (p) => {
        if (p.pid !== null && (s.paused || !s.running)) flaw('watch installed while paused or off');
        installed = p.pid === null ? null : p;
        return answer(ok({ watching: p.pid !== null, pid: p.pid }), p.pid !== null);
      },
    },
    post: () => {
      if (s.paused || s.locked) flaw('posted while paused or locked');
      for (const e of t.posts.at(-1)!) {
        const m = born(e), what = `${e.kind} ${e.label ?? e.value ?? e.value_len ?? e.ts}`;
        if (!m) flaw(`${what} posted with no step that gathered it`);
        else if (m.paused || m.locked || !m.running) flaw(`${what} gathered while paused, locked or off`);
        else if (m.epoch !== s.epoch) flaw(`${what} gathered before a pause and posted after it`);
        else if (e.kind === 'selection' && !m.typed) flaw(`${what} selected text read with share_typed_text off`);
        if (e.value !== null && !madeAtTs(e.ts)?.typed) flaw(`${what} text queued with share_typed_text off`);
        if (e.kind === 'value') {
          const len = e.value_len as number;
          postedEdits.set(len, e.edits as number);
          const before = [...values].filter(([l, v]) => l <= len && clean(v)).length;
          const used = [...postedEdits].filter(([l]) => l <= len && clean(values.get(l)!)).reduce((a, [, k]) => a + k, 0);
          if (used > before) flaw(`${what} merges ${used} edits where ${before} were gathered since the last pause`);
        }
      }
      return autoPost ? Promise.resolve(200) : new Promise<number>((r) => replies.push(r));
    },
  });
  const mark = (at = t.clock) => madeAt.set(at, moment());
  const tick = async () => {
    mark(t.clock + 500);
    await t.run(0.5, TURNS);
    if (!s.running) {
      if (installed !== null) flaw('watch kept while off');
      return;
    }
    if (s.paused) {
      s.pauseTicked = true;
      if (installed !== null) flaw('watch kept after a tick saw the pause');
    } else if (held.length === 0 && installed !== null && (installed.read_value === true) !== s.typed) {
      flaw('watch reads the text against share_typed_text');
    }
  };
  const setTyped = (on: boolean) => {
    s.typed = on;
    t.policy = { allowTypedText: on, senseCounts: true, redact: false };
  };
  const select = () => {
    n += 1;
    selections.set(n, moment());
    t.notify('selection', element({ element_key: 'k1', ...(installed?.read_selected_text === true && { selected_text: 's'.repeat(n) }) }));
  };
  // AttentionSampler pauses the shared watch whenever its intake stops reading.
  const setPaused = (on: boolean) => {
    t.intakePaused = on;
    t.axWatch.pause(on);
  };
  const pause = async () => {
    // Half the time an attach gets as far as its watch, which then answers only after a tick saw the pause.
    if (hold && rand() < 0.5) {
      while (held.length > 0 && !held[0]!.watch) {
        mark();
        held.shift()!.release();
        await settle(TURNS);
      }
    }
    if (!s.paused) Object.assign(s, { paused: true, epoch: s.epoch + 1, pauseTicked: false });
    setPaused(true);
  };
  mark();
  await t.start();
  for (let i = 0; i < steps; i += 1) {
    const op = hold && rand() < 0.12 ? 'answer' : next();
    ops.push(op);
    t.advance(1);
    switch (op) {
      case 'tick': await tick(); continue;
      case 'focus': mark(); t.notify('focus', element({ element_key: 'k1', label: `f${++n}`, value_length: length })); break;
      case 'value':
        length += 1;
        values.set(length, moment());
        t.notify('value', element({ element_key: 'k1', value_length: length, ...(installed?.read_value === true && { value: `v${length}` }) }));
        break;
      case 'selection': select(); break;
      // The helper still reads with the switch as it was until a tick watches again.
      case 'typed, selection': setTyped(!s.typed); select(); break;
      case 'title': mark(); t.notify('title', element({ element_key: 'k1', window_title: `t${++n}` })); break;
      case 'front': mark(); t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: rand() < 0.2 ? null : 702 }); break;
      // An app comes to the front and leaves it while the helper answers for it.
      case 'switch':
        mark();
        t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: 702 });
        await settle(TURNS);
        held.shift()?.release();
        await settle(TURNS);
        t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: null });
        break;
      case 'pause': await pause(); break;
      case 'resume': s.paused = false; setPaused(false); break;
      // Shown and hidden again between two ticks while the front app changes.
      case 'blink':
        s.paused = false;
        setPaused(false);
        mark();
        t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: 702 });
        await settle(TURNS);
        await pause();
        break;
      case 'lock': s.locked = true; t.recorder.update(sample({ locked: true })); break;
      case 'unlock': s.locked = false; mark(); t.recorder.update(sample()); break;
      case 'typed': setTyped(!s.typed); break;
      case 'off':
        s.running = false;
        t.recorder.stop();
        await settle(TURNS);
        if (installed !== null) flaw('watch kept while off');
        break;
      case 'on': s.running = true; mark(); t.recorder.start(); break;
      case 'answer': {
        mark();
        // After a tick saw the pause, a watch asked for before it answers first.
        const i = s.paused && s.pauseTicked ? held.findIndex((h) => h.watch) : -1;
        held.splice(Math.max(i, 0), 1)[0]?.release();
        break;
      }
      default: replies.shift()?.(Number(op.slice(5)));
    }
    await settle(TURNS);
  }
  // Unpaused, unlocked and on again: the recorder watches with the switch as it is and posts what it gathers now.
  ops.push('last resume');
  hold = false;
  while (held.length > 0) { mark(); held.shift()!.release(); await settle(20); }
  autoPost = true;
  for (const r of replies.splice(0)) r(200);
  await settle(20);
  // The switch flips against the watch there is, which the next tick must ask for again unless the recorder dropped it.
  setTyped(installed?.read_value !== true);
  s.locked = false;
  mark();
  t.recorder.update(sample());
  if (!s.running) { s.running = true; mark(); t.recorder.start(); await settle(20); }
  s.paused = false;
  setPaused(false);
  await tick();
  mark();
  t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: 702 });
  await settle(20);
  mark();
  t.notify('focus', element({ element_key: 'k1', label: 'last', value_length: length }));
  for (let i = 0; i < 12; i += 1) await tick();
  if (!t.posts.flat().some((e) => e.label === 'last')) flaw('a focus after the last resume was never posted');
  return { broken, ops };
}

const PAUSE_SEEDS = Array.from({ length: 100 }, (_, i) => i + 1);

test(`pauses, locks, the switch, share_typed_text and failed posts in any order (${PAUSE_SEEDS.length} seeds × 160 steps): nothing gathered while paused, locked or off, or before a pause, is posted; no watch while paused; the selected text only with share_typed_text`, async () => {
  for (const seed of PAUSE_SEEDS) {
    const { broken, ops } = await pauseRun(seed, 160);
    assert.deepEqual(broken, [], `seed ${seed}: ${ops.join(' ')}`);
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

test('a restarted helper gets the watches from the supervisor; the recorder asks again only for what never answered', async () => {
  const t = setup();
  await t.start();
  t.helperRunning(false);
  t.helperRunning(true);
  await settle(20);
  assert.deepEqual(t.requests.map(([op]) => op), ['workspace.watch', 'attention.sample', 'ax.watch']);
  t.notify('focus', element({ label: 'After' }));
  await t.run(5);
  assert.deepEqual(t.posts.flat().map((e) => [e.kind, e.label]), [['app', null], ['focus', 'After']]);
  let exited = true;
  const failed = setup({ helper: { 'ax.watch': (p) => (exited ? err('helper_exited') : ok({ watching: true, pid: p.pid })) } });
  await failed.start();
  exited = false;
  failed.helperRunning(false);
  failed.helperRunning(true);
  await settle(20);
  assert.deepEqual(failed.requests.map(([op]) => op), ['workspace.watch', 'attention.sample', 'ax.watch', 'attention.sample', 'ax.watch']);
});

// ---- The fields the macOS helper gives the recorder; Windows gives none of them (the tests above)

/** ok-ax.ndjson's TextEdit element, with its `element_key`. */
const keyed = (key: string, over: Record<string, unknown> = {}) => element({ element_key: key, ...over });

test('a value or selection change whose source_key is not the element last focused is dropped', async () => {
  const t = setup({ policy: { allowTypedText: true, senseCounts: true, redact: false } });
  await t.start();
  t.notify('focus', keyed('a81f3c'));
  t.notify('value', keyed('a81f3c', { value_length: 29 }), 702, { source_key: '5d02e1' });
  t.notify('selection', keyed('a81f3c', { selected_text: 'milk' }), 702, { source_key: '5d02e1' });
  await t.run(5);
  assert.deepEqual(t.kinds(), ['app', 'focus']);
  t.notify('value', keyed('a81f3c', { value_length: 29 }), 702, { source_key: 'a81f3c' });
  t.notify('selection', keyed('a81f3c', { selected_text: 'milk' }), 702, { source_key: 'a81f3c' });
  await t.run(5);
  assert.deepEqual(t.kinds(), ['app', 'focus', 'selection', 'value'], 'a selection settles in 0.8 s, a value in 1.5 s');
});

test('share_typed_text on: the watch reads the value, and a value event carries the last change\'s text', async () => {
  const t = setup({ policy: { allowTypedText: true, senseCounts: true, redact: false } });
  await t.start();
  assert.deepEqual(t.watches(), [watchOf(702, true)]);
  t.notify('focus', keyed('a81f3c'));
  t.notify('value', keyed('a81f3c', { value_length: 28, value: 'Shopping list\nmilk\neggs\nbrea' }), 702, { source_key: 'a81f3c' });
  t.notify('value', keyed('a81f3c', { value_length: 29, value: 'Shopping list\nmilk\neggs\nbread' }), 702, { source_key: 'a81f3c' });
  await t.run(5);
  const value = t.posts.flat().find((e) => e.kind === 'value')!;
  assert.deepEqual([value.value, value.value_len, value.edits], ['Shopping list\nmilk\neggs\nbread', 29, 2]);
  const off = setup();
  await off.start();
  off.notify('focus', keyed('a81f3c'));
  off.notify('value', keyed('a81f3c', { value: 'leaked' }), 702, { source_key: 'a81f3c' });
  await off.run(5);
  assert.equal(off.posts.flat().find((e) => e.kind === 'value')!.value, null, 'the switch is off');
  const windows = setup({ policy: { allowTypedText: true, senseCounts: true, redact: false } });
  await windows.start();
  windows.notify('focus');
  windows.notify('value', element({ value_length: 11 }));
  await windows.run(5);
  assert.equal(windows.posts.flat().find((e) => e.kind === 'value')!.value, null, 'no value from the helper (Windows)');
});
