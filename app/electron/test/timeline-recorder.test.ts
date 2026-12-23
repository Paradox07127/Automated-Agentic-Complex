// The timeline recorder (src/main/timeline/recorder.ts): its switch, the window and action records, the tree reads and the
// batches, on a fake platform helper, a fake agentd and a fake clock. Nothing here watches the real system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import type { FakeAnswer } from './fake-helper.ts';
import type { TimelinePolicy, TimelineRecord } from '../src/common/timeline.ts';
import { TimelineRecorder, type TimelinePorts } from '../src/main/timeline/recorder.ts';
import { settle } from './wait.ts';

const NO_RULES = parseBlacklist({ mode: 'deny' });
const ON: TimelinePolicy = { allowActions: true, allowWindowText: true, allowTypedText: true, redact: false };

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const FULL = 'window "notes.txt"\n  button "Save"';
const tree = (mode: string, id: string, text = mode === 'no_change' ? '' : `${mode} ${id}`) =>
  ok({ matched: true, tree_id: id, mode, text, lines: 1, truncated: false, secure: false });
/** The helper's answers: a full tree without `previous`, else a diff whose id counts up. */
function trees() {
  let n = 0;
  return (p: Record<string, unknown>) => (p.previous === undefined ? tree('full', `t${++n}`, FULL) : tree('diff', `t${++n}`));
}

/** The helper's `ax_element` of TextEdit's Save button. */
const button = { role: 'AXButton', native_role: 'AXButton', subrole: null, label: 'Save', value_length: null, window_title: 'notes.txt' };

function sample(over: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null },
    frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false,
    fullscreen: false, cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null,
    frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null, ...over,
  };
}
const NOTES = { app: 'Notes', bundleId: 'com.apple.Notes', pid: 800, windowId: 900, title: 'Groceries', urlHost: null };

function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { helper?: Record<string, Answer>; post?: () => Promise<number>; policy?: TimelinePolicy; blacklist?: BlacklistRules } = {}) {
  let clock = 1_763_539_200_000;
  const timers: { ms: number; fn: () => void; due: number; live: boolean }[] = [];
  let policy = o.policy ?? ON;
  let intakePaused = false;
  let pauses = 0;
  const requests: [string, Record<string, unknown>][] = [];
  const posts: TimelineRecord[][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = { 'input.actions': (p) => ok({ watching: p.enabled }), 'ax.window_tree': trees(), ...o.helper };
  const ports: TimelinePorts = {
    helper: {
      request: async (op, params = {}) => {
        requests.push([op, params]);
        const a = helper[op];
        if (a === undefined) return err('unsupported');
        return typeof a === 'function' ? a(params) : a;
      },
    },
    post: async (body) => { posts.push(body.records); return o.post ? o.post() : 200; },
    blacklist: () => o.blacklist ?? NO_RULES,
    policy: () => policy,
    intakePaused: () => intakePaused,
    pauses: () => pauses,
    ownPids: () => [4000],
    now: () => clock,
    every: (ms, fn) => {
      const t = { ms, fn, due: clock + ms, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    log: (line) => logs.push(line),
  };
  const recorder = new TimelineRecorder(ports);
  /** What the sampler sees, sent each second from start as a sample taken then. */
  let current: AttentionSample | null = null;
  const started = clock;
  const show = (s: AttentionSample) => {
    current = s;
    recorder.update({ ...s, ts: clock / 1000 });
  };
  return {
    recorder, helper, requests, posts, logs,
    get intervals() { return timers.filter((t) => t.live).map((t) => t.ms); },
    set policy(p: TimelinePolicy) { policy = p; },
    /** As AxWatchMux counts them, each pause that begins counts one. */
    set intakePaused(p: boolean) { if (p && !intakePaused) pauses += 1; intakePaused = p; },
    async start(s: AttentionSample | null = sample()) { recorder.start(); await settle(20); if (s) show(s); await settle(20); },
    /** A sample of `s` now, and each second after. */
    show,
    /** 100 ms steps for `ms`. */
    async run(ms: number) {
      for (let i = 0; i < ms / 100; i += 1) {
        clock += 100;
        for (const t of [...timers]) {
          if (!t.live || t.due > clock) continue;
          t.due += t.ms;
          t.fn();
        }
        if (current && (clock - started) % 1000 === 0) recorder.update({ ...current, ts: clock / 1000 });
        await settle(20);
      }
    },
    act(kind: string, more: Record<string, unknown> = {}) {
      recorder.event('input.action', { kind, pid: 702, target: button, ...more });
    },
    ops: (op: string) => requests.filter(([name]) => name === op).map(([, p]) => p),
    records: () => posts.flat(),
  };
}

test('allowActions off: no input.actions, no tree read, nothing posted', async () => {
  const t = setup({ policy: { ...ON, allowActions: false } });
  await t.start();
  t.act('click');
  t.recorder.mirror({ ts: 1, kind: 'value', app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', urlHost: null,
    doc: null, role: 'AXTextArea', subrole: null, label: 'Body', value: 'milk', valueLen: 4, shrink: 0, edits: 1 });
  await t.run(6000);
  assert.deepEqual(t.requests, []);
  assert.deepEqual(t.posts, []);
});

test('while agentd\'s screen intake is paused input.actions is off, no tree is read and nothing is posted; they come back after', async () => {
  const t = setup();
  await t.start();
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => r.kind), ['window']);
  t.intakePaused = true;
  await t.run(500);
  assert.deepEqual(t.ops('input.actions').at(-1), { enabled: false });
  const reads = t.ops('ax.window_tree').length;
  t.act('click');
  t.show(sample({ front: NOTES }));
  t.recorder.mirror({ ts: 1, kind: 'value', app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', urlHost: null,
    doc: null, role: 'AXTextArea', subrole: null, label: 'Body', value: 'milk', valueLen: 4, shrink: 0, edits: 1 });
  await t.run(6000);
  assert.equal(t.ops('ax.window_tree').length, reads);
  assert.equal(t.posts.length, 1);
  t.intakePaused = false;
  await t.run(500);
  assert.deepEqual(t.ops('input.actions').at(-1), { enabled: true });
  await t.run(1000);
  t.act('click', { pid: 800, target: { ...button, window_title: 'Groceries' } });
  await t.run(6000);
  assert.deepEqual(t.records().slice(1).map((r) => [r.kind, r.app]), [['window', 'Notes'], ['click', 'Notes']]);
});

test('actions, typed text and a window change caught before a tick sees the pause are dropped and read nothing, not posted after it', async () => {
  const t = setup();
  await t.start();
  await t.run(5000);
  t.intakePaused = true;
  const reads = t.ops('ax.window_tree').length;
  t.act('click');
  t.act('shortcut', { keys: 'cmd+s' });
  t.recorder.mirror({ ts: 1, kind: 'value', app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', urlHost: null,
    doc: null, role: 'AXTextArea', subrole: null, label: 'Body', value: 'milk', valueLen: 4, shrink: 0, edits: 1 });
  t.show(sample({ front: NOTES }));
  await t.run(500);
  assert.deepEqual(t.ops('input.actions').at(-1), { enabled: false });
  assert.equal(t.ops('ax.window_tree').length, reads);
  t.intakePaused = false;
  await t.run(7000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.app]), [['window', 'TextEdit'], ['window', 'Notes']]);
});

test('records queued when a pause comes, seen at a tick or begun and ended between two, are dropped, not posted after it', async () => {
  for (const seen of [true, false]) {
    const t = setup();
    await t.start();
    await t.run(5000);
    t.act('shortcut', { keys: 'cmd+s' });
    await t.run(1000);
    assert.deepEqual(t.records().map((r) => r.kind), ['window'], 'queued under the post interval');
    t.intakePaused = true;
    if (seen) await t.run(500);
    t.intakePaused = false;
    await t.run(1000);
    t.act('click', { kind: 'shortcut', keys: 'cmd+w' });
    await t.run(7000);
    const after = t.records().slice(1).filter((r) => r.kind !== 'window').map((r) => r.keys);
    assert.deepEqual(after, ['cmd+w'], `pause ${seen ? 'seen' : 'unseen'} at a tick`);
  }
});

test('a pause begun and ended between two ticks drops what came before, during and right after it, which may have been caught during it', async () => {
  for (const kind of ['shortcut', 'click']) {
    const t = setup();
    await t.start();
    await t.run(5000);
    t.act(kind, { keys: 'pre' });
    await t.run(1000);
    t.intakePaused = true;
    t.act(kind, { keys: 'during' });
    t.intakePaused = false;
    t.act(kind, { keys: 'right-after-resume' });
    await t.run(7000);
    t.act(kind, { keys: 'later' });
    await t.run(7000);
    const keys = t.records().filter((r) => r.kind !== 'window').map((r) => r.keys);
    assert.deepEqual(keys, ['later'], kind);
  }
});

test('after a pause between two ticks the listener is restarted, and what it caught before it stopped is dropped; without a pause all is kept', async () => {
  for (const pause of [true, false]) {
    let stopped = later<void>();
    const t = setup({ helper: { 'input.actions': async (p) => { if (!p.enabled) await stopped.promise; return ok({ watching: p.enabled }); } } });
    await t.start();
    await t.run(5000);
    t.act('shortcut', { keys: 'posted' });
    await t.run(6000);
    if (pause) {
      t.intakePaused = true;
      t.intakePaused = false;
    }
    await t.run(500);
    t.act('shortcut', { keys: 'in-flight' });
    if (pause) assert.deepEqual(t.ops('input.actions'), [{ enabled: true }, { enabled: false }], 'no start goes before the stop is answered');
    stopped.resolve();
    await settle(20);
    await t.run(500);
    t.act('shortcut', { keys: 'later' });
    await t.run(7000);
    const keys = t.records().filter((r) => r.kind !== 'window').map((r) => r.keys);
    assert.deepEqual(keys, pause ? ['posted', 'later'] : ['posted', 'in-flight', 'later'], pause ? 'paused' : 'not paused');
    assert.deepEqual(t.ops('input.actions'), pause ? [{ enabled: true }, { enabled: false }, { enabled: true }] : [{ enabled: true }]);
    stopped = later<void>();
  }
});

test('a tree read due while the screen is asleep is not made; the action goes without a tree', async () => {
  const t = setup();
  await t.start();
  await t.run(5000);
  const reads = t.ops('ax.window_tree').length;
  t.act('click');
  t.show(sample({ asleep: true }));
  await t.run(6000);
  assert.equal(t.ops('ax.window_tree').length, reads);
  assert.deepEqual(t.records().map((r) => [r.kind, r.tree?.mode ?? null]), [['window', 'full'], ['click', null]]);
});

test('a tree answer that comes after the window changed is dropped; its click goes without one', async () => {
  const pending = later<FakeAnswer>();
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree('full', 't1', FULL), pending.promise, tree('full', 'n1', 'notes tree')];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! } });
  await t.start();
  await t.run(1000);
  t.act('click');
  await t.run(300);
  t.show(sample({ front: NOTES }));
  await settle(20);
  assert.equal(t.ops('ax.window_tree').length, 2, 'the new window waits for the read in flight');
  pending.resolve(tree('diff', 't2'));
  await settle(20);
  assert.deepEqual(t.ops('ax.window_tree').at(-1), { pid: 800 });
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.app, r.tree?.text ?? null]), [['window', 'TextEdit', FULL], ['click', 'TextEdit', null],
    ['window', 'Notes', 'notes tree']]);
});

test('allowWindowText off: the window and the click are recorded and no tree is read', async () => {
  const t = setup({ policy: { ...ON, allowWindowText: false } });
  await t.start();
  t.act('click');
  t.show(sample({ front: NOTES }));
  await t.run(5000);
  assert.deepEqual(t.ops('ax.window_tree'), []);
  assert.deepEqual(t.ops('input.actions'), [{ enabled: true }]);
  assert.deepEqual(t.records().map((r) => [r.kind, r.app, r.tree]), [['window', 'TextEdit', null], ['click', 'TextEdit', null],
    ['window', 'Notes', null]]);
});

test('a tree read that returns after a switch to a blocked tab in the same window is not posted under the allowed tab', async () => {
  const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: 'Docs', urlHost: 'docs.example' };
  const pending = later<FakeAnswer>();
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree('full', 't1', FULL), pending.promise];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! },
    blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.example'] }) });
  await t.start(sample({ front: SAFARI }));
  await t.run(1000);
  t.act('click', { target: { ...button, window_title: 'Docs' } });
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 2);
  t.show(sample({ front: { ...SAFARI, title: 'Account', urlHost: 'bank.example' } }));
  pending.resolve(tree('diff', 't2', 'MARKER balance'));
  await t.run(5000);
  assert.deepEqual(t.records().filter((r) => r.tree?.text.includes('MARKER')).map((r) => r.url_host), []);
  assert.deepEqual(t.records().map((r) => [r.kind, r.url_host, r.tree?.mode ?? null]), [['window', 'docs.example', 'full'],
    ['click', 'docs.example', null]]);
});

test('an action whose own window is not the sampled one is not recorded and reads no tree', async () => {
  const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: 'Docs', urlHost: 'docs.example' };
  const t = setup({ blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.example'] }) });
  await t.start(sample({ front: SAFARI }));
  await t.run(5000);
  t.act('click', { target: { ...button, label: 'Transfer', window_title: 'Account' } });
  await t.run(5000);
  assert.equal(t.ops('ax.window_tree').length, 1);
  assert.deepEqual(t.records().filter((r) => r.tree !== null).map((r) => r.kind), ['window']);
  assert.deepEqual(t.records().filter((r) => r.target?.title === 'Transfer'), []);
});

test('a tree is kept only when a sample after the read still shows its window without secure input', async () => {
  const pending = [later<FakeAnswer>(), later<FakeAnswer>()];
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree('full', 't1', FULL), pending[0]!.promise, pending[1]!.promise];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! } });
  await t.start();
  await t.run(1000);
  t.act('click');
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 2);
  t.show(sample({ secureInput: true }));
  pending[0]!.resolve(tree('diff', 't2', 'MARKER typed'));
  await t.run(5000);
  t.show(sample());
  t.act('click');
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 3);
  t.show(sample({ secureInput: true }));
  t.show(sample());
  pending[1]!.resolve(tree('diff', 't3', 'MARKER again'));
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.tree?.text ?? null]), [['window', FULL], ['click', null], ['click', null]],
    'secure input after the click, during the read or after it keeps the tree out');
});

test('our own process, another app\'s pid and a blacklisted window are not recorded or read', async () => {
  const own = setup();
  await own.start(sample({ front: { ...NOTES, pid: 4000 } }));
  own.recorder.event('input.action', { kind: 'click', pid: 4000, target: button });
  await own.run(5000);
  assert.deepEqual([own.ops('ax.window_tree'), own.posts], [[], []]);
  const other = setup();
  await other.start();
  other.recorder.event('input.action', { kind: 'click', pid: 800, target: button });
  await other.run(5000);
  assert.deepEqual(other.records().map((r) => r.kind), ['window']);
  const listed = setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }) });
  await listed.start();
  listed.act('click');
  await listed.run(5000);
  assert.deepEqual([listed.ops('ax.window_tree'), listed.posts], [[], []]);
});

test('secure input: the window and the click are recorded without a tree, and no tree is read', async () => {
  const t = setup();
  await t.start(sample({ secureInput: true }));
  t.act('click', { target: { ...button, value: 'x' } });
  await t.run(5000);
  assert.deepEqual(t.ops('ax.window_tree'), []);
  assert.deepEqual(t.records().map((r) => [r.kind, r.tree, r.target?.value ?? null]), [['window', null, null],
    ['click', null, null]]);
});

test('the helper diffs against a tree only once agentd took it; a refused full tree is asked for again', async () => {
  const statuses = [422, 200];
  const t = setup({ post: async () => statuses.shift() ?? 200 });
  await t.start();
  await t.run(5000);
  assert.deepEqual(t.posts.map((b) => b.map((r) => r.tree?.mode ?? null)), [['full']]);
  t.act('click');
  await t.run(300);
  assert.deepEqual(t.ops('ax.window_tree').at(-1), { pid: 702 }, 'no diff against the refused t1');
  await t.run(5000);
  t.act('click');
  await t.run(300);
  assert.deepEqual(t.ops('ax.window_tree').at(-1), { pid: 702, previous: 't2' });
});

test('records queued while share_actions is on are dropped when it turns off', async () => {
  const t = setup();
  await t.start();
  t.act('shortcut', { keys: 'command+s', target: null });
  t.policy = { ...ON, allowActions: false };
  await t.run(500);
  t.policy = ON;
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => r.kind), ['window'], 'only the window sampled again once share_actions is back');
});
