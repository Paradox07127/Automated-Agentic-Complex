// The timeline recorder (src/main/timeline/recorder.ts): its switch, the window and action records, the tree reads and the
// batches, on a fake platform helper, a fake agentd and a fake clock. Nothing here watches the real system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActivityEvent } from '../src/common/activity.ts';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { attentionSample, err, type FakeAnswer, ok } from './fake-helper.ts';
import type { TimelinePolicy, TimelineRecord } from '../src/common/timeline.ts';
import { TimelineRecorder, type TimelinePorts } from '../src/main/timeline/recorder.ts';
import { settle } from './wait.ts';

const NO_RULES = parseBlacklist({ mode: 'deny' });
const ON: TimelinePolicy = { allowActions: true, allowWindowText: true, allowTypedText: true, redact: false };

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const FULL = '0 window notes.txt\n\t1 button Save';
const tree = (text: string, over: Record<string, unknown> = {}) => ok({ matched: true, text, truncated: false, secure: false, ...over });

/** The helper's `ax_element` of TextEdit's Save button. */
const button = { role: 'AXButton', subrole: null, label: 'Save', value_length: null, window_title: 'notes.txt' };

/** ActivityRecorder's event of typed text. */
const TYPED: ActivityEvent = { ts: 1, kind: 'value', app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', url_host: null,
  doc: null, role: 'AXTextArea', subrole: null, label: 'Body', value: 'milk', value_len: 4, shrink: 0, edits: 1 };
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
  const requests: [string, Record<string, unknown>][] = [];
  const posts: TimelineRecord[][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = { 'input.actions': (p) => ok({ watching: p.enabled }), 'ax.window_tree': tree(FULL), ...o.helper };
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
  recorder.intake(true);
  /** What the sampler sees, sent each second from start as a sample taken then. */
  let current: AttentionSample | null = null;
  const started = clock;
  const show = (s: AttentionSample) => {
    current = s;
    recorder.update({ ...s, ts: clock / 1000 });
  };
  return {
    recorder, helper, requests, posts, logs,
    set policy(p: TimelinePolicy) { policy = p; },
    async start(s: AttentionSample | null = attentionSample()) { recorder.start(); await settle(20); if (s) show(s); await settle(20); },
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
  t.recorder.mirror(TYPED);
  await t.run(6000);
  assert.deepEqual(t.requests, []);
  assert.deepEqual(t.posts, []);
});

test('while agentd\'s screen intake is paused input.actions is off, no tree is read and nothing is posted; they come back after', async () => {
  const t = setup();
  await t.start();
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => r.kind), ['window']);
  t.recorder.intake(false);
  assert.deepEqual(t.ops('input.actions').at(-1), { enabled: false });
  const reads = t.ops('ax.window_tree').length;
  t.act('click');
  t.show(attentionSample({ front: NOTES }));
  t.recorder.mirror(TYPED);
  await t.run(6000);
  assert.equal(t.ops('ax.window_tree').length, reads);
  assert.equal(t.posts.length, 1);
  t.recorder.intake(true);
  await t.run(500);
  assert.deepEqual(t.ops('input.actions').at(-1), { enabled: true });
  await t.run(1000);
  t.act('click', { pid: 800, target: { ...button, window_title: 'Groceries' } });
  await t.run(6000);
  assert.deepEqual(t.records().slice(1).map((r) => [r.kind, r.app]), [['window', 'Notes'], ['click', 'Notes']]);
});

test('nothing caught before or during a pause, or before the helper stopped its listener, is posted after it, though it is shorter than a tick or comes while stopped', async () => {
  for (const how of ['ticked', 'between ticks', 'stopped', 'post in flight'] as const) {
    const stopped = later<void>(), sent = later<number>();
    let status: number | Promise<number> = 200;
    const t = setup({ post: async () => status,
      helper: { 'input.actions': async (p) => { if (!p.enabled) await stopped.promise; return ok({ watching: p.enabled }); } } });
    const caught = (keys: string) => {
      t.act('shortcut', { keys });
      t.act('click', { keys });
      t.act('shortcut', { keys, pid: 800 });
      t.recorder.mirror({ ...TYPED, value: keys });
    };
    await t.start();
    await t.run(5000);
    t.posts.length = 0;
    if (how === 'post in flight') status = sent.promise;
    caught('before');
    if (how === 'post in flight') await t.run(5000);
    if (how === 'stopped') t.recorder.stop();
    t.recorder.intake(false);
    caught('during');
    if (how === 'ticked') await t.run(1000);
    t.recorder.intake(true);
    if (how === 'stopped') t.recorder.start();
    caught('unanswered');
    await t.run(1000);
    assert.deepEqual(t.ops('input.actions').slice(1), [{ enabled: false }], `${how}: no start goes before the stop is answered`);
    caught('unanswered');
    stopped.resolve();
    status = 200;
    sent.resolve(503);
    t.posts.length = 0;
    await t.run(1000);
    t.act('shortcut', { keys: 'later' });
    await t.run(7000);
    assert.deepEqual(t.records().map((r) => r.keys ?? r.text).filter((k) => k !== null), ['later'], how);
  }
});

test('allowWindowText off: the window and the click are recorded and no tree is read', async () => {
  const t = setup({ policy: { ...ON, allowWindowText: false } });
  await t.start();
  t.act('click');
  t.show(attentionSample({ front: NOTES }));
  await t.run(5000);
  assert.deepEqual(t.ops('ax.window_tree'), []);
  assert.deepEqual(t.ops('input.actions'), [{ enabled: true }]);
  assert.deepEqual(t.records().map((r) => [r.kind, r.app, r.tree]), [['window', 'TextEdit', null], ['click', 'TextEdit', null],
    ['window', 'Notes', null]]);
});

test('a tree read that returns after a switch to a blocked tab in the same window is not posted under the allowed tab', async () => {
  const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: 'Docs', urlHost: 'docs.example' };
  const pending = later<FakeAnswer>();
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree(FULL), pending.promise];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! },
    blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.example'] }) });
  await t.start(attentionSample({ front: SAFARI }));
  await t.run(1000);
  t.act('click', { target: { ...button, window_title: 'Docs' } });
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 2);
  t.show(attentionSample({ front: { ...SAFARI, title: 'Account', urlHost: 'bank.example' } }));
  pending.resolve(tree('MARKER balance'));
  await t.run(5000);
  assert.deepEqual(t.records().filter((r) => r.tree?.text.includes('MARKER')).map((r) => r.url_host), []);
  assert.deepEqual(t.records().map((r) => [r.kind, r.url_host, r.tree?.mode ?? null]), [['window', 'docs.example', 'full'],
    ['click', 'docs.example', null]]);
});

test('an action whose own window is not the sampled one is not recorded and reads no tree', async () => {
  const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: 'Docs', urlHost: 'docs.example' };
  const t = setup({ blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.example'] }) });
  await t.start(attentionSample({ front: SAFARI }));
  await t.run(5000);
  t.act('click', { target: { ...button, label: 'Transfer', window_title: 'Account' } });
  await t.run(5000);
  assert.equal(t.ops('ax.window_tree').length, 1);
  assert.deepEqual(t.records().filter((r) => r.tree !== null).map((r) => r.kind), ['window']);
  assert.deepEqual(t.records().filter((r) => r.target?.title === 'Transfer'), []);
});

test('a tree is kept only when a sample after the read still shows its window without secure input', async () => {
  const pending = [later<FakeAnswer>(), later<FakeAnswer>()];
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree(FULL), pending[0]!.promise, pending[1]!.promise];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! } });
  await t.start();
  await t.run(1000);
  t.act('click');
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 2);
  t.show(attentionSample({ secureInput: true }));
  pending[0]!.resolve(tree('MARKER typed'));
  await t.run(5000);
  t.show(attentionSample());
  t.act('click');
  await t.run(300);
  assert.equal(t.ops('ax.window_tree').length, 3);
  t.show(attentionSample({ secureInput: true }));
  t.show(attentionSample());
  pending[1]!.resolve(tree('MARKER again'));
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.tree?.text ?? null]), [['window', FULL], ['click', null], ['click', null]],
    'secure input after the click, during the read or after it keeps the tree out');
});

test('our own process and another app\'s pid are not recorded or read', async () => {
  const own = setup();
  await own.start(attentionSample({ front: { ...NOTES, pid: 4000 } }));
  own.recorder.event('input.action', { kind: 'click', pid: 4000, target: button });
  await own.run(5000);
  assert.deepEqual([own.ops('ax.window_tree'), own.posts], [[], []]);
  const other = setup();
  await other.start();
  other.recorder.event('input.action', { kind: 'click', pid: 800, target: button });
  await other.run(5000);
  assert.deepEqual(other.records().map((r) => r.kind), ['window']);
});

test('secure input: the window and the click are recorded without a tree, and no tree is read', async () => {
  const t = setup();
  await t.start(attentionSample({ secureInput: true }));
  t.act('click', { target: { ...button, value: 'x' } });
  await t.run(5000);
  assert.deepEqual(t.ops('ax.window_tree'), []);
  assert.deepEqual(t.records().map((r) => [r.kind, r.tree, r.target?.value ?? null]), [['window', null, null],
    ['click', null, null]]);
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

test('a tree answer that comes after the window changed is dropped; its click goes without one', async () => {
  const pending = later<FakeAnswer>();
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree(FULL), pending.promise, tree('notes tree')];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! } });
  await t.start();
  await t.run(1000);
  t.act('click');
  await t.run(300);
  t.show(attentionSample({ front: NOTES }));
  await settle(20);
  assert.equal(t.ops('ax.window_tree').length, 2, 'the new window waits for the read in flight');
  pending.resolve(tree('0 window late'));
  await settle(20);
  assert.deepEqual(t.ops('ax.window_tree').at(-1), { pid: 800 });
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.app, r.tree?.text ?? null]), [['window', 'TextEdit', FULL], ['click', 'TextEdit', null],
    ['window', 'Notes', 'notes tree']]);
});

test('an action carries only the lines its window did not show before, wherever they moved; the lines count as shown once agentd took them', async () => {
  let status = 200;
  const now = (text: string, over = {}) => { t.helper['ax.window_tree'] = tree(text, over); };
  const click = async () => { t.act('click'); await t.run(8000); return t.records().at(-1)!.tree; };
  const t = setup({ post: async () => status });
  await t.start();
  await t.run(6000);
  const moved = '0 window notes.txt\n\t1 button New\n\t2 button Save';
  now(moved);
  assert.deepEqual(await click(), { mode: 'diff', text: '+\t1 button New' });
  const reads = t.ops('ax.window_tree').length;
  assert.equal(await click(), null);
  assert.equal(t.ops('ax.window_tree').length, reads + 2, 'what the click started may still be changing: read once more');
  now(`${moved}\n\t3 button Cut`, { truncated: true });
  assert.deepEqual(await click(), { mode: 'diff', text: '+\t3 button Cut' });
  assert.equal((await click())?.mode, 'full', 'a cut tree is no base');
  now(moved);
  assert.equal((await click())?.mode, 'full');
  status = 400;
  now(`${moved}\n\t3 button Lost`);
  await click();
  assert.equal((await click())?.mode, 'full', 'agentd refused the tree before');
});
