// The timeline recorder (src/main/timeline/): its switches, the window, action and typing records, the tree reads and the
// batches, on a fake platform helper, a fake agentd and a fake clock. Nothing here watches the real system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { attentionSample, err, type FakeAnswer, ok } from './fake-helper.ts';
import type { TimelinePolicy, TimelineRecord } from '../src/common/timeline.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { TimelineRecorder, type TimelinePorts } from '../src/main/timeline/recorder.ts';
import { settle } from './wait.ts';

const NO_RULES = parseBlacklist({});
const ON: TimelinePolicy = { allowText: true, allowTypedText: true, senseCounts: true };

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const FULL = '0 window notes.txt\n\t1 button Save';
const tree = (text: string, over: Record<string, unknown> = {}) => ok({ matched: true, text, truncated: false, secure: false, ...over });

/** The helper's `ax_element` of TextEdit's Save button. */
const button = { role: 'AXButton', subrole: null, label: 'Save', value_length: null, window_title: 'notes.txt' };

/** Its text area. */
const area = (over: Record<string, unknown> = {}) => ({ role: 'AXTextArea', subrole: null, label: 'Body', value_length: 0,
  window_title: 'notes.txt', doc: '/Users/u/notes.txt', ...over });
const TEXTEDIT = { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' };
const UNWATCH = { pid: null, notifications: [] };
const frontOf = (front: Record<string, unknown> | null) => ok({ ts: 0, locked: false, front: front && { ...front, window: null } });
const NOTES = { app: 'Notes', bundleId: 'com.apple.Notes', pid: 800, windowId: 900, title: 'Groceries', urlHost: null };

function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { helper?: Record<string, Answer>; post?: () => Promise<number>; policy?: TimelinePolicy; blacklist?: BlacklistRules } = {}) {
  let clock = 1_763_539_200_000;
  const timers: { ms: number; fn: () => void; due: number; live: boolean }[] = [];
  let policy = o.policy ?? ON, policyReads = 0;
  const requests: [string, Record<string, unknown>][] = [];
  const posts: TimelineRecord[][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = { 'input.actions': (p) => ok({ watching: p.enabled }), 'ax.window_tree': tree(FULL),
    'attention.sample': frontOf(TEXTEDIT), 'workspace.watch': (p) => ok({ watching: p.enabled }),
    'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }), ...o.helper };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    const a = helper[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const workspace = new WorkspaceWatch({ request }), axWatch = new AxWatchMux({ request });
  const ports: TimelinePorts = {
    helper: { request }, workspace, axWatch,
    post: async (body) => { posts.push(body.records); return o.post ? o.post() : 200; },
    blacklist: () => o.blacklist ?? NO_RULES,
    policy: () => { policyReads += 1; return policy; },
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
  const show = (s: AttentionSample, ago = 0) => {
    current = s;
    recorder.update({ ...s, ts: clock / 1000 - ago });
  };
  const notify = (notification: string, el: unknown = area(), over: Record<string, unknown> = {}) => {
    axWatch.event('ax.notification', { pid: 702, notification, element: el, ...over });
  };
  return {
    recorder, helper, posts, logs, workspace, axWatch, notify,
    get policyReads() { return policyReads; },
    /** The text area gets the focus and then this text, and the text is selected. */
    type(text: string) {
      notify('focus');
      notify('value', area({ value_length: text.length, value: text }));
      notify('selection', area({ selected_text: text }));
    },
    set policy(p: TimelinePolicy) { policy = p; },
    async start(s: AttentionSample | null = attentionSample()) { recorder.start(); await settle(20); if (s) show(s); await settle(20); },
    /** A sample of `s`, taken `ago` seconds before it arrives now, and one each second after. */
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

test('without share_screen_text only where the input is, what was typed and what was selected are recorded', async () => {
  const t = setup({ policy: { ...ON, allowText: false } });
  await t.start();
  t.act('click');
  t.type('milk');
  await t.run(6000);
  assert.deepEqual([t.ops('input.actions'), t.ops('ax.window_tree')], [[], []]);
  const app = { app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, window_title: 'notes.txt', url_host: null,
    doc: '/Users/u/notes.txt', keys: null, tree: null };
  const target = { role: 'AXTextArea', subrole: null, title: 'Body', description: null, identifier: null, value: null };
  assert.deepEqual(t.records().map(({ ts, ...r }) => r), [
    { ...app, kind: 'focus', target: null, text: null, value_len: null },
    { ...app, kind: 'selection', target, text: 'milk', value_len: 4 },
    { ...app, kind: 'text_input', target, text: 'milk', value_len: 4 }]);
});

test('nothing typed is recorded while the sample is locked or asleep; a password field keeps neither its text nor its length', async () => {
  const t = setup({ policy: { ...ON, allowText: false } });
  await t.start(null);
  t.show(attentionSample({ locked: true }));
  t.type('locked');
  await t.run(6000);
  t.show(attentionSample({ asleep: true }));
  t.type('asleep');
  await t.run(6000);
  assert.deepEqual(t.posts, []);
  t.show(attentionSample());
  t.type('just before the lock');
  t.show(attentionSample({ locked: true }));
  await t.run(6000);
  assert.deepEqual(t.posts, []);
  t.show(attentionSample());
  await t.run(6000);
  t.posts.length = 0;
  t.notify('focus', area({ label: '支付密码' }));
  t.notify('value', area({ label: '支付密码', value_length: 7, value: 'hunter2' }));
  await t.run(6000);
  assert.deepEqual(t.records().map((r) => [r.kind, r.text, r.value_len]), [['text_input', null, null]]);
});

test('an empty accessibility title cannot override the excluded window seen around an edit', async () => {
  const t = setup({ policy: { ...ON, allowText: false }, blacklist: parseBlacklist({ titles: ['Payroll'] }) });
  const payroll = attentionSample();
  payroll.front!.title = 'Payroll';
  await t.start(payroll);
  t.notify('focus', area({ window_title: 'Payroll' }));
  t.notify('value', area({ window_title: '', value_length: 4, value: 'wage' }));
  t.notify('selection', area({ window_title: '', selected_text: 'wage' }));
  t.notify('title', null, { window: { title: '', doc: null } });
  t.notify('focus', area({ window_title: '' }));
  await t.run(6000);
  assert.deepEqual(t.records().map(r => [r.kind, r.text]), []);
});

const chrome = { app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 702, windowId: 640 };
const page = (title: string | null, urlHost: string | null) => attentionSample({ front: { ...chrome, title, urlHost } });
// A sample names no title for a window that may be private.
const hidden = (frontIncognito: true | null) => attentionSample({ front: { ...chrome, title: null, urlHost: null }, frontIncognito });
const mail = page('Inbox', 'mail.example.com'), vault = page('Vault', 'vault.example.com');
const browser = () => setup({ policy: { ...ON, allowText: false }, blacklist: parseBlacklist({ domains: ['vault.example.com'], titles: ['Payroll'] }),
  helper: { 'attention.sample': frontOf({ pid: chrome.pid, name: chrome.app, app_id: chrome.bundleId }) } });

test('typing watches only while the sampled window is allowed, and keeps counts in an allowed window without typed text', async () => {
  const t = browser();
  await t.start(null);
  const watch = () => {
    const w = t.ops('ax.watch').at(-1);
    return [w?.pid ?? null, w?.read_value, w?.read_selected_text];
  };
  const off = [null, undefined, undefined], on = [chrome.pid, true, true];
  const initial = watch();
  t.show(hidden(true));
  const incognito = watch();
  t.show(vault);
  assert.deepEqual({ initial, incognito, excluded: watch() }, { initial: off, incognito: off, excluded: off });
  for (const blocked of [hidden(true), hidden(null), page('Inbox', 'vault.example.com'), page('Payroll', 'mail.example.com'),
    page(null, 'mail.example.com'), page('Inbox', null), { ...mail, secureInput: true }, { ...mail, locked: true },
    { ...mail, asleep: true }, attentionSample({ front: null }), attentionSample({ front: NOTES })]) {
    t.show(mail);
    assert.deepEqual(watch(), on);
    t.show(blocked);
    assert.deepEqual(watch(), off, JSON.stringify(blocked.front));
  }
  t.show(mail);
  await t.run(100);
  t.notify('window', null);
  assert.deepEqual(watch(), off);
  await settle(20);
  const reading = later<FakeAnswer>();
  t.helper['ax.watch'] = p => p.read_value ? reading.promise : ok({ pid: p.pid, watching: true });
  t.show(mail);
  t.notify('focus', area({ window_title: 'Inbox' }));
  t.notify('selection', area({ window_title: 'Inbox' }));
  t.notify('value', area({ window_title: 'Inbox', value_length: 4 }));
  await t.run(1000);
  reading.resolve(ok({ pid: chrome.pid, watching: true, element: area({ window_title: 'Inbox', value_length: 4,
    value: 'milk', selected_text: 'ilk' }) }));
  await t.run(5000);
  assert.deepEqual(t.records().map(r => r.text).filter(Boolean), ['ilk', 'milk']);
  const watches = t.ops('ax.watch').length;
  t.notify('title', null, { window: { title: 'Inbox (1)' } });
  t.notify('value', area({ window_title: 'Inbox (1)', value_length: 5, value: 'bread' }));
  t.notify('value', area({ window_title: 'Inbox (1)', value_length: 0, value: '' }));
  t.show(page('Inbox (1)', 'mail.example.com'));
  await t.run(5000);
  assert.equal(t.ops('ax.watch').length, watches);
  assert.deepEqual(t.records().map(r => r.text).filter(Boolean), ['ilk', 'milk', 'bread']);
  t.notify('focus', area({ window_title: 'Payroll' }));
  assert.deepEqual(watch(), off);
  t.show(mail);
  t.notify('title', null, { window: { title: 'Payroll' } });
  assert.deepEqual(watch(), off);

  // With only counts on and attention sharing ax.watch, an allowed window keeps value notifications and counts; blocked ones drop them.
  t.helper['ax.watch'] = p => ok({ watching: p.pid !== null, pid: p.pid });
  await t.axWatch.set('attention', { pid: chrome.pid, notifications: ['focus', 'window', 'title', 'geometry'], onNotification: () => {} });
  t.policy = { ...ON, allowText: false, allowTypedText: false };
  t.recorder.settingsChanged();
  t.posts.length = 0;
  t.show(mail);
  await settle(20);
  assert.deepEqual(t.ops('ax.watch').at(-1), { pid: chrome.pid, notifications: ['focus', 'geometry', 'selection', 'title', 'value', 'window'] });
  t.notify('focus', area({ window_title: 'Inbox' }));
  t.notify('value', area({ window_title: 'Inbox', value_length: 6 }));
  await t.run(6000);
  assert.deepEqual(t.records().filter(r => r.kind === 'text_input').map(r => [r.text, r.value_len]), [[null, 6]]);
  for (const blocked of [hidden(true), vault]) {
    t.show(blocked);
    await settle(20);
    assert.deepEqual(t.ops('ax.watch').at(-1), { pid: chrome.pid, notifications: ['focus', 'geometry', 'title', 'window'] });
    t.show(mail);
    await settle(20);
    assert.deepEqual(t.ops('ax.watch').at(-1), { pid: chrome.pid, notifications: ['focus', 'geometry', 'selection', 'title', 'value', 'window'] });
  }
});

test('what was typed goes with the page it was typed on, and not at all when that is not clear', async () => {
  const notes = attentionSample({ front: NOTES });
  // `late`: a sample taken before the edit that arrives after it. `was`: the title at the focus, before the edit's own.
  const rows: [string, AttentionSample, string | null, AttentionSample, string[], { late?: AttentionSample; was?: string }?][] = [
    ['the same page', mail, 'Inbox', mail, ['mail.example.com']],
    ['a page of another title', mail, 'Inbox', page('Bank', 'bank.example.com'), ['mail.example.com']],
    ['another app', mail, 'Inbox', notes, ['mail.example.com']],
    ['another site under the same title', mail, 'Inbox', page('Inbox', 'bank.example.com'), []],
    ['from a private window', hidden(true), 'Inbox', mail, []],
    ['from a window of unknown private state', hidden(null), 'Inbox', mail, []],
    ['a private window next, which may have the same title', mail, 'Inbox', hidden(true), []],
    ['from an excluded site', vault, 'Vault', mail, []],
    ['from an excluded site, title unread', vault, null, mail, []],
    ['another app, title unread', mail, null, notes, []],
    ['the same page, seen late too', mail, 'Inbox', notes, ['mail.example.com'], { late: mail }],
    ['a private window seen late', mail, 'Inbox', notes, [], { late: hidden(true) }],
    ['an excluded site of the same title seen late', mail, 'Inbox', notes, [], { late: page('Inbox', 'vault.example.com') }],
    ['an excluded site seen late, title unread', mail, null, mail, [], { late: vault }],
    ['a new title the samples did not show', page('Public', 'docs.example.com'), 'Payroll', notes, [], { was: 'Public' }],
    ['a new excluded title', page('Public', 'docs.example.com'), 'Payroll', page('Payroll', 'docs.example.com'), [], { was: 'Public' }],
    ['a new title, excluded before', page('Payroll', 'docs.example.com'), 'Public', page('Public', 'docs.example.com'), [], { was: 'Payroll' }],
    ['an excluded title on the same site, title unread', page('Payroll', 'docs.example.com'), null, page('Public', 'docs.example.com'), []],
  ];
  for (const [name, on, title, then, hosts, { late, was = title } = {}] of rows) {
    const t = browser();
    await t.start(on);
    const field = (over = {}) => area({ element_key: 'editor', window_title: title, doc: null, ...over });
    t.notify('focus', field({ window_title: was, label: was === title ? 'Body' : `${was} field` }));
    await t.run(200);
    t.notify('value', field({ value_length: 4, value: 'milk' }));
    t.notify('selection', field({ selected_text: 'milk' }));
    if (late) t.show(late, 0.1);
    if (then.front?.title === title) t.helper['ax.watch'] = p => ok({ pid: p.pid, watching: true,
      element: field({ value_length: 4, value: p.read_value ? 'milk' : null, selected_text: p.read_selected_text ? 'milk' : null }) });
    t.show(then);
    await t.run(8000);
    for (const kind of ['text_input', 'selection']) {
      assert.deepEqual(t.records().filter((r) => r.kind === kind).map((r) => [r.url_host, r.window_title, r.target?.title, r.text]),
        hosts.map((h) => [h, title, 'Body', 'milk']), `${name}: ${kind}`);
    }
  }
});

test('the typed and the selected text are read and sent only with share_typed_text on; a change of the switch watches again', async () => {
  const t = setup({ policy: { ...ON, allowText: false, allowTypedText: false } });
  await t.start();
  t.type('secret');
  await t.run(6000);
  assert.equal(t.ops('ax.watch').at(-1)!.read_value, undefined);
  assert.ok(!JSON.stringify(t.posts).includes('secret'));
  t.policy = { ...ON, allowText: false };
  await t.run(500);
  assert.deepEqual([t.ops('ax.watch').at(-1)!.read_value, t.ops('ax.watch').at(-1)!.read_selected_text], [true, true]);
  t.type('hello');
  await t.run(6000);
  assert.deepEqual(t.records().filter((r) => r.text !== null).map((r) => [r.kind, r.text]), [['selection', 'hello'], ['text_input', 'hello']]);
});

test('a value or selection change whose source_key is not the element last focused is dropped', async () => {
  const t = setup({ policy: { ...ON, allowText: false } });
  await t.start();
  const keyed = (over: Record<string, unknown> = {}) => area({ element_key: 'a81f3c', ...over });
  t.notify('focus', keyed());
  t.notify('value', keyed({ value_length: 29 }), { source_key: '5d02e1' });
  t.notify('selection', keyed({ selected_text: 'milk' }), { source_key: '5d02e1' });
  await t.run(6000);
  assert.deepEqual(t.records().map((r) => r.kind), ['focus']);
});

test('turning typing back on leaves out old text, even from a pending edit or a failed post', async () => {
  const sent = later<number>();
  let status: number | Promise<number> = sent.promise;
  const t = setup({ post: async () => status });
  await t.start();
  t.type('in flight');
  await t.run(5000);
  t.posts.length = 0;
  t.type('queued');
  await t.run(2000);
  t.type('pending');
  t.policy = { ...ON, allowTypedText: false };
  t.recorder.settingsChanged();
  await t.run(100);
  t.type('late');
  t.policy = ON;
  t.recorder.settingsChanged();
  status = 200;
  sent.resolve(503);
  await t.run(5500);
  t.type('new');
  await t.run(5500);
  assert.deepEqual(t.records().filter(r => r.text !== null).map(r => [r.kind, r.text]), [['selection', 'new'], ['text_input', 'new']]);
});

test('a change of the typing switch while the app that came to the front is being read still watches that app', async () => {
  const t = setup({ policy: { ...ON, allowTypedText: false } });
  await t.start();
  const front = later<FakeAnswer>();
  t.helper['attention.sample'] = () => front.promise;
  t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: 703 });
  await settle(20);
  t.policy = ON;
  t.recorder.settingsChanged();
  front.resolve(frontOf({ ...TEXTEDIT, pid: 703 }));
  await settle(20);
  assert.deepEqual([t.ops('ax.watch').at(-1)!.pid, t.ops('ax.watch').at(-1)!.read_value], [null, undefined]);
  const sample = attentionSample();
  sample.front!.pid = 703;
  t.show(sample);
  assert.deepEqual([t.ops('ax.watch').at(-1)!.pid, t.ops('ax.watch').at(-1)!.read_value], [703, true]);
});

test('revoking counts keeps the text but removes lengths, including a pending selection', async () => {
  const t = setup();
  await t.start();
  t.type('queued');
  await t.run(2000);
  t.type('pending');
  t.policy = { ...ON, senseCounts: false };
  t.recorder.settingsChanged();
  t.policy = ON;
  t.recorder.settingsChanged();
  await t.run(5500);
  assert.deepEqual(t.records().filter(r => r.text !== null).map(r => [r.text, r.value_len]),
    [['queued', null], ['queued', null], ['pending', null], ['pending', null]]);
});

test('our own process, an app excluded by its id or its program file name, or no front app is not watched for typing', async () => {
  const packaged = { pid: 702, name: 'Notepad', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', exe: 'Notepad.exe' };
  for (const [front, rules] of [[{ ...TEXTEDIT, pid: 4000 }, {}], [TEXTEDIT, { bundle_ids: ['com.apple.TextEdit'] }],
    [packaged, { bundle_ids: ['notepad.exe'] }], [null, {}]] as const) {
    const t = setup({ helper: { 'attention.sample': frontOf(front) }, blacklist: parseBlacklist(rules) });
    await t.start();
    t.type('milk');
    await t.run(5000);
    assert.deepEqual(t.ops('ax.watch').filter((w) => w.pid !== null), [], JSON.stringify(front));
    assert.ok(!JSON.stringify(t.posts).includes('milk'));
  }
  const t = setup();
  await t.start();
  t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: null });
  await settle(20);
  assert.deepEqual(t.ops('ax.watch').at(-1), UNWATCH);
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
  t.type('milk');
  await t.run(6000);
  assert.deepEqual(t.ops('ax.watch').at(-1), UNWATCH);
  assert.equal(t.ops('ax.window_tree').length, reads);
  assert.equal(t.posts.length, 1);
  const settled = t.policyReads;
  await t.run(6000);
  assert.equal(t.policyReads, settled, 'the settings are not read');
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
    };
    await t.start();
    await t.run(5000);
    t.posts.length = 0;
    if (how === 'post in flight') status = sent.promise;
    caught('before');
    t.type('before');
    if (how === 'post in flight') await t.run(5000);
    if (how === 'stopped') t.recorder.stop();
    t.recorder.intake(false);
    caught('during');
    t.type('during');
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

test('a tree read that returns after a switch to a blocked tab in the same window is not posted under the allowed tab', async () => {
  const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: 'Docs', urlHost: 'docs.example' };
  const pending = later<FakeAnswer>();
  const answers: (FakeAnswer | Promise<FakeAnswer>)[] = [tree(FULL), pending.promise];
  const t = setup({ helper: { 'ax.window_tree': () => answers.shift()! },
    blacklist: parseBlacklist({ domains: ['bank.example'] }) });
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
  const t = setup({ blacklist: parseBlacklist({ domains: ['bank.example'] }) });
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

test('a failed batch goes back to the front and is sent again, one post at a time; a refused one is dropped', async () => {
  const replies = [later<number>(), later<number>(), later<number>()];
  let n = 0;
  const t = setup({ post: () => replies[n++]!.promise });
  await t.start();
  t.act('shortcut', { keys: 'a' });
  await t.run(5500);
  t.act('shortcut', { keys: 'b' });
  await t.run(10_000);
  assert.equal(t.posts.length, 1);
  replies[0]!.resolve(503);
  await t.run(6000);
  const keys = (post: TimelineRecord[]) => post.map((r) => r.keys).filter((k) => k !== null);
  assert.deepEqual(keys(t.posts[1]!), ['a', 'b']);
  replies[1]!.resolve(400);
  await t.run(6000);
  t.act('shortcut', { keys: 'c' });
  await t.run(6000);
  assert.deepEqual(keys(t.posts[2]!), ['c']);
  assert.deepEqual(t.logs, ['TIMELINE post refused status=400']);
});

test('actions queued while share_screen_text is on are dropped when it turns off, what was typed is not', async () => {
  const t = setup();
  await t.start();
  t.act('shortcut', { keys: 'command+s', target: null });
  t.type('milk');
  await t.run(2000);
  t.act('shortcut', { pid: 800, keys: 'command+a', target: null });
  t.policy = { ...ON, allowText: false };
  await t.run(500);
  t.policy = ON;
  t.recorder.settingsChanged();
  t.show(attentionSample({ front: NOTES }));
  await t.run(5000);
  assert.deepEqual(t.records().map((r) => r.kind), ['focus', 'selection', 'text_input', 'window'],
    'of the windows only the one sampled again once share_screen_text is back');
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
