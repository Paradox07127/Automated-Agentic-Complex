import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SystemNote } from '../src/common/notify.ts';
import { i18n } from '../src/common/i18n.ts';
import type { Cancel, EventSource, StreamEvent } from '../src/common/page.ts';
import { StackSource } from '../src/common/stack-source.ts';

type Json = Record<string, unknown>;

/** Replies per `METHOD path` (404 otherwise) and records every request. */
class Transport {
  calls: { method: string; path: string; json: unknown }[] = [];
  replies = new Map<string, { status: number; body: string }>();
  set(method: string, path: string, body: unknown, status = 200) {
    this.replies.set(`${method} ${path}`, { status, body: JSON.stringify(body) });
  }
  request = async (method: string, path: string, json?: unknown) => {
    this.calls.push({ method, path, json });
    return this.replies.get(`${method} ${path}`) ?? { status: 404, body: '{"error":"not_found"}' };
  };
}

class Feed implements EventSource {
  live = new Set<{ onEvent: (e: StreamEvent) => void; onReload?: () => void }>();
  subscribe(onEvent: (e: StreamEvent) => void, onReload?: () => void): Cancel {
    const s = { onEvent, onReload };
    this.live.add(s);
    return () => { this.live.delete(s); };
  }
  push(data: unknown) { for (const s of this.live) s.onEvent({ event: 'stack', id: null, data: JSON.stringify(data) }); }
}

class Harness {
  transport = new Transport();
  feed = new Feed();
  hidden = false;
  fullscreen = false;
  systemNotes = true;
  appHidden = false;
  performing = false;
  granted = true;
  sounds = 0;
  posted: SystemNote[] = [];
  withdrawn: string[][] = [];
  pushes: Json[] = [];
  ids: string[][] = [];
  source = new StackSource({
    request: this.transport.request, avatarHidden: () => this.hidden, frontFullscreen: () => this.fullscreen, appHidden: () => this.appHidden, performing: () => this.performing,
    systemNotes: () => this.systemNotes,
    playSound: () => { this.sounds += 1; },
    notifier: { post: async (n) => { this.posted.push(n); return this.granted; }, withdraw: (ids) => { this.withdrawn.push(ids); } },
  });
  constructor() {
    this.source.onPush = (ids) => this.ids.push(ids);
  }
  listen() {
    this.source.subscribe((e) => this.pushes.push(JSON.parse(e.data) as Json));
  }
  get cards(): Json[] { return this.source.snapshot().cards; }
  card(id: string): Json | undefined { return this.cards.find((c) => c.id === id); }
}

const flush = () => new Promise((r) => setImmediate(r));
const view = (cards: Json[], o: { notes?: string[] } = {}) => ({ cards,
  notes: o.notes ?? [], now: 0 });
const approval = (id: string, mode = 'sound') => ({ id, kind: 'approval', at: 1, item: {}, presentation: { mode, system_note: false } });
const reminder = (id: string) => ({ id, kind: 'notice', variant: 'reminder', title: '交周报', at: 1, presentation: { mode: 'card', system_note: true,
  note: { kind: 'reminder', text: '交周报', session_id: null } } });

test('agentd\'s stack: read at start, then each feed push; a new sounding card sounds once', async () => {
  const h = new Harness();
  h.transport.set('GET', '/stack', view([approval('a1')]));
  h.source.start(h.feed);
  await flush();
  assert.equal(h.sounds, 1);
  assert.deepEqual(h.ids.at(-1), ['a1']);
  assert.equal(h.source.presents('a1'), true);
  h.feed.push(view([approval('a1'), approval('a2', 'card')]));
  assert.equal(h.sounds, 1, 'a1 was seen, a2 does not sound');
  h.feed.push(view([]));
  assert.equal(h.source.presents('a1'), false);
});

test('an approval between the first read and the start of the feed reaches the desktop', async () => {
  const h = new Harness();
  h.transport.set('GET', '/stack', view([]));
  h.source.start(h.feed);
  await flush();
  h.transport.set('GET', '/stack', view([approval('a1')]));
  for (const s of h.feed.live) s.onEvent({ event: 'stream', id: null, data: '{"latest_seq":1}' });
  await flush();
  assert.equal(h.source.presents('a1'), true);
  assert.equal(h.sounds, 1);
});

test('an approval that comes while the app is hidden sounds when the system shows no notification of it', async () => {
  const h = new Harness();
  h.appHidden = true;
  h.source.start(h.feed);
  h.feed.push(view([approval('a1')]));
  await flush();
  assert.deepEqual([h.posted.map((n) => n.sound), h.sounds], [[true], 0]);
  h.granted = false;
  h.feed.push(view([approval('a1'), approval('a2'), approval('a3', 'card')]));
  await flush();
  assert.deepEqual([h.posted.length, h.sounds], [3, 1]);
});

test('a finished task sounds once and she hands nothing over for it: the bubble draws no card of it', () => {
  const h = new Harness();
  h.source.start(h.feed);
  h.feed.push(view([{ id: 'd-1', kind: 'delivery', title: '周报', task_id: 'job:j1', at: 1, presentation: { mode: 'sound', system_note: false } }]));
  assert.deepEqual([h.sounds, h.ids.at(-1), h.source.presents('d-1')], [1, [], false]);
});

test('a voice that fails is told on one card, which stays until the user closes it or the voice works again', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  const fail = (reason: string) => h.source.speechFailed(JSON.stringify({ reason }));
  const codes = () => h.cards.map((c) => c.code);
  fail('timeout');
  const first = h.cards[0]!;
  assert.equal(first.variant, 'failed');
  t.mock.timers.tick(60 * 60_000);
  fail('unsupported:no_reference');
  h.source.setVoiceState({ state: 'unreachable', reason: 'unsupported:no_reference' });
  h.source.setVoiceState({ state: 'cold', reason: 'probe:idle' });
  assert.deepEqual([codes(), h.cards[0]!.id], [['unsupported:no_reference'], first.id], 'the same card, with the newest reason');
  h.source.setVoiceState({ state: 'ready', reason: null });
  assert.deepEqual(codes(), []);
  fail('timeout');
  assert.deepEqual(codes(), ['timeout']);
  assert.notEqual(h.cards[0]!.id, first.id, 'the page shows a card it put away no more');
  h.source.collapse(h.cards[0]!.id as string);
  t.mock.timers.tick(60 * 60_000);
  fail('timeout');
  assert.deepEqual(codes(), [], 'closed: told again only after the voice worked');
  h.source.stop();
  h.source.start(h.feed);
  h.source.setVoiceState({ state: 'cold', reason: 'probe:unreachable' });
  fail('timeout');
  assert.deepEqual(codes(), ['timeout'], 'a new run of agentd may have another engine');
  h.source.stop();
  assert.deepEqual(codes(), []);
});

test('a voice that works again at once leaves its failure readable for 30 s, and a next failure takes the place of it', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  const codes = () => h.cards.map((c) => c.code);
  h.source.speechFailed('{"reason":"timeout"}');
  t.mock.timers.tick(1_000);
  h.source.setVoiceState({ state: 'ready', reason: null });
  assert.deepEqual(codes(), ['timeout']);
  h.source.speechFailed('{"reason":"unreachable"}');
  assert.deepEqual(codes(), ['unreachable']);
  h.source.setVoiceState({ state: 'ready', reason: null });
  t.mock.timers.tick(30_000);
  assert.deepEqual(codes(), []);
});

test('a voice that fails on and off while her panels are hidden posts one notification, and its card waits for her', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  h.fullscreen = true;
  for (let i = 0; i < 10; i += 1) {
    h.source.speechFailed('{"reason":"timeout"}');
    t.mock.timers.tick(5_000);
    if (i < 9) h.source.setVoiceState({ state: 'ready', reason: null });
  }
  h.fullscreen = false;
  t.mock.timers.tick(11 * 60_000);
  assert.deepEqual([h.posted.length, h.cards.map((c) => c.code)], [1, ['timeout']]);
});

test('a failure that came after the voice\'s keeps its place over it when she fails another line', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  h.source.speechFailed('{"reason":"timeout"}');
  t.mock.timers.tick(1_000);
  h.source.addFailure('switch-failed', '没切换成');
  t.mock.timers.tick(1_000);
  h.source.speechFailed('{"reason":"timeout"}');
  const newest = h.cards.reduce((a, c) => (Number(c.at) > Number(a.at) ? c : a));
  assert.equal(newest.title, '没切换成');
});

test('a stack read answered after a newer stack event or a newer read is dropped', async () => {
  const h = new Harness();
  const answers: ((cards: Json[]) => void)[] = [];
  h.transport.request = (method, path, json) => {
    h.transport.calls.push({ method, path, json });
    return new Promise((resolve) => { answers.push((cards) => resolve({ status: 200, body: JSON.stringify(view(cards)) })); });
  };
  h.source = new StackSource({ request: h.transport.request, avatarHidden: () => false, frontFullscreen: () => false, appHidden: () => false, performing: () => false, systemNotes: () => true, playSound() {},
    notifier: { post: async () => true, withdraw() {} } });
  h.source.start(h.feed);
  h.feed.push(view([approval('a1')]));
  answers[0]!([]);
  await flush();
  assert.deepEqual(h.cards.map((c) => c.id), ['a1']);
  for (const s of h.feed.live) { s.onReload!(); s.onReload!(); }
  answers[2]!([approval('a3')]);
  answers[1]!([approval('a2')]);
  await flush();
  assert.deepEqual(h.cards.map((c) => c.id), ['a3']);
});

test('while she is hidden a card agentd lets go to a notification is posted once, reported, and taken back once agentd drops it', async () => {
  const h = new Harness();
  h.hidden = true;
  h.source.start(h.feed);
  h.feed.push(view([reminder('rem-c1')]));
  await flush();
  assert.deepEqual(h.posted, [{ id: 'rem-c1', kind: 'reminder', text: '交周报', sound: false, sessionId: null }]);
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c1/presented', json: { posted: true } });
  assert.equal(h.source.notificationPath('rem-c1'), '/tasks?tab=sched');
  h.feed.push(view([reminder('rem-c1')]));
  h.feed.push(view([], { notes: ['rem-c1'] }));
  await flush();
  assert.equal(h.posted.length, 1);
  h.feed.push(view([], { notes: [] }));
  assert.deepEqual(h.withdrawn, [['rem-c1']]);
  // One the system would not show is reported so; while she shows nothing is posted.
  h.granted = false;
  h.feed.push(view([reminder('rem-c2')]));
  await flush();
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c2/presented', json: { posted: false } });
  h.hidden = false;
  h.feed.push(view([reminder('rem-c3')]));
  await flush();
  assert.equal(h.posted.length, 2);
  // A silent one leaves while she is hidden, with nothing posted.
  h.hidden = true;
  const silent = reminder('rem-c4');
  h.feed.push(view([{ ...silent, presentation: { ...silent.presentation, mode: 'silent' } }]));
  await flush();
  assert.equal(h.posted.length, 2);
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c4/presented', json: { posted: true } });
});

test('while she dances a due reminder and an ask reach the user as notifications, and the reminder is not told again after it', async () => {
  const h = new Harness();
  h.transport.set('GET', '/stack', view([]));
  h.source.start(h.feed);
  await flush();
  h.performing = true;
  h.feed.push(view([reminder('r1'), approval('a1')]));
  await flush();
  assert.deepEqual(h.posted.map((n) => [n.id, n.kind]), [['r1', 'reminder'], ['a1', 'waiting']]);
  assert.deepEqual(h.transport.calls.filter((c) => c.path.endsWith('/presented')).map((c) => c.path), ['/stack/cards/r1/presented']);
  h.source.addFailure('drop', '没有导入');
  assert.equal(h.posted.at(-1)!.text, '没有导入');
  h.performing = false;
  h.feed.push(view([approval('a1')]));
  assert.deepEqual([h.posted.length, h.sounds, h.cards.map((c) => c.id)], [3, 0, ['a1']]);
});

test('an approval and a due reminder that wait as a dance begins are notified once, without a second sound, and stay in the stack', async () => {
  const h = new Harness();
  h.source.start(h.feed);
  const quiet = reminder('r2');
  quiet.presentation.mode = 'silent';
  const waiting = [approval('a1'), reminder('r1'), quiet, { ...approval('a2'), collapsed: true }];
  h.feed.push(view(waiting));
  assert.deepEqual([h.posted.length, h.sounds], [0, 1]);
  h.source.tellOpen();
  assert.equal(h.posted.length, 0, 'she does not dance');
  h.performing = true;
  h.source.tellOpen();
  h.feed.push(view(waiting));
  await flush();
  assert.deepEqual(h.posted.map((n) => [n.id, n.kind, n.sound]), [['a1', 'waiting', false], ['r1', 'reminder', false]], 'a2 the user put away, r2 makes no sign');
  assert.equal(h.sounds, 1);
  // The next dance of the evening.
  h.performing = false;
  h.source.tellOpen();
  h.performing = true;
  h.source.tellOpen();
  h.feed.push(view([]));
  assert.deepEqual([h.posted.length, h.withdrawn], [2, [['a1', 'r1']]]);
  assert.deepEqual(h.transport.calls.filter((c) => c.path.endsWith('/presented')), []);
});

test('one firing of a reminder is one notification, whichever card carries it, and settles the card that is there', async () => {
  const h = new Harness();
  const card = (id: string, ...ids: string[]) => ({ ...reminder(id), timed_revisions: Object.fromEntries(ids.map((x) => [x, 2])) });
  const receipts = () => h.transport.calls.filter((c) => c.path.endsWith('/presented')).map((c) => [c.path.split('/')[3], c.json]);
  h.source.start(h.feed);
  h.performing = true;
  h.feed.push(view([card('rem-a-2', 'a'), card('rem-b-2', 'b')]));
  h.feed.push(view([card('announce-7', 'a', 'b')]));
  await flush();
  assert.deepEqual([h.posted.map((n) => n.id), h.withdrawn], [['rem-a-2', 'rem-b-2'], []]);
  assert.deepEqual(receipts().at(-1), ['announce-7', { posted: true }]);
  // agentd took the receipt of the first card before it heard of the second.
  h.feed.push(view([card('rem-c-2', 'c')]));
  await flush();
  h.feed.push(view([], { notes: ['rem-c-2'] }));
  h.feed.push(view([card('announce-8', 'c')], { notes: ['rem-c-2'] }));
  await flush();
  assert.deepEqual([h.posted.length, receipts().at(-1)], [3, ['announce-8', { posted: true }]]);
  h.source.tellOpen();
  assert.equal(h.posted.length, 3);
  // Settled in the app: its notification goes, as those of a and b did, and the next firing is told again.
  h.feed.push(view([card('announce-9', 'd')]));
  h.feed.push(view([{ ...card('rem-d-3', 'd'), timed_revisions: { d: 3 } }]));
  assert.deepEqual([h.posted.slice(3).map((n) => n.id), h.withdrawn], [['announce-9', 'rem-d-3'], [['rem-a-2', 'rem-b-2'], ['rem-c-2'], ['announce-9']]]);
});

test('the notifications a group of reminders stands for stay until the group is settled', async () => {
  const h = new Harness();
  const card = (id: string, ...ids: string[]) => ({ ...reminder(id), timed_revisions: Object.fromEntries(ids.map((x) => [x, 2])) });
  h.source.start(h.feed);
  h.hidden = true;
  h.feed.push(view([card('rem-a-2', 'a'), card('rem-b-2', 'b')]));
  h.feed.push(view([card('announce-7', 'a', 'b')]));
  await flush();
  h.feed.push(view([], { notes: ['announce-7'] }));
  assert.deepEqual(h.withdrawn, []);
  h.feed.push(view([]));
  assert.deepEqual(h.withdrawn.flat(), ['rem-a-2', 'rem-b-2']);
});

test('a reminder settled while the notification to replace its own is refused leaves none, and the other is told once one can be shown', async () => {
  const h = new Harness();
  const card = (id: string, ...ids: string[]) => ({ ...reminder(id), timed_revisions: Object.fromEntries(ids.map((x) => [x, 2])) });
  h.source.start(h.feed);
  h.hidden = true;
  h.feed.push(view([card('rem-a-2', 'a')]));
  await flush();
  h.granted = false;
  h.feed.push(view([card('announce-7', 'a', 'b')]));
  h.feed.push(view([card('announce-8', 'b')]));
  await flush();
  assert.ok(h.withdrawn.flat().includes('rem-a-2'));
  h.granted = true;
  h.feed.push(view([card('announce-9', 'b')]));
  await flush();
  assert.equal(h.posted.at(-1)!.id, 'announce-9');
});

test('a card that tells a reminder already told and a new one takes the place of its notification; one that comes back is told again', async () => {
  const h = new Harness();
  const card = (id: string, ...ids: string[]) => ({ ...reminder(id), timed_revisions: Object.fromEntries(ids.map((x) => [x, 2])) });
  h.source.start(h.feed);
  h.hidden = true;
  h.feed.push(view([card('rem-a-2', 'a')]));
  h.feed.push(view([card('announce-7', 'a', 'b')]));
  await flush();
  assert.deepEqual([h.posted.map((n) => n.id), h.withdrawn], [['rem-a-2', 'announce-7'], [['rem-a-2']]]);
  h.feed.push(view([]));
  h.feed.push(view([card('rem-a-2', 'a')]));
  await flush();
  assert.deepEqual([h.posted.map((n) => n.id), h.withdrawn.at(-1)], [['rem-a-2', 'announce-7', 'rem-a-2'], ['announce-7']]);
  h.granted = false;
  h.feed.push(view([card('announce-8', 'a', 'b')]));
  await flush();
  assert.deepEqual(h.withdrawn.length, 2, 'the system took no new one: the old one stays');
  h.feed.push(view([card('announce-9', 'b')]));
  assert.deepEqual(h.withdrawn.at(-1), ['rem-a-2'], 'until its reminder is settled');
});

test('a reminder that goes from one card to another sounds once', () => {
  const h = new Harness();
  const card = (id: string) => ({ ...reminder(id), timed_revisions: { a: 2 }, presentation: { mode: 'sound', system_note: false } });
  h.source.start(h.feed);
  h.feed.push(view([card('rem-a-2')]));
  h.feed.push(view([card('announce-7')]));
  assert.equal(h.sounds, 1);
});

test('no card that is open as a dance begins is notified once the user turned system notifications off', () => {
  const h = new Harness();
  h.source.start(h.feed);
  h.feed.push(view([approval('a1'), reminder('r1')]));
  h.systemNotes = false;
  h.performing = true;
  h.source.tellOpen();
  assert.deepEqual(h.posted, []);
});

test('a lost presentation receipt is sent again for that firing without a second notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = new Harness(), path = '/stack/cards/rem-c1-7/presented';
  h.hidden = true;
  h.source.start(h.feed);
  h.transport.set('POST', path, {}, 503);
  h.feed.push(view([reminder('rem-c1-7')]));
  await flush();
  h.feed.push(view([reminder('rem-c1-7')]));
  await flush();
  h.transport.set('POST', path, { ok: true });
  t.mock.timers.tick(3000);
  await flush();
  h.feed.push(view([reminder('rem-c1-7')]));
  await flush();
  assert.deepEqual(h.transport.calls.filter((c) => c.method === 'POST'), Array(3).fill({ method: 'POST', path, json: { posted: true } }));
  assert.equal(h.posted.length, 1);
  h.transport.set('POST', '/stack/cards/rem-c1-8/presented', {}, 503);
  h.feed.push(view([reminder('rem-c1-8')]));
  await flush();
  h.feed.push(view([reminder('rem-c1-9')]));
  await flush();
  t.mock.timers.tick(3000);
  assert.equal(h.transport.calls.at(-1)?.path, '/stack/cards/rem-c1-9/presented');
});

test('agentd gone: its cards leave and its notifications are taken back; the shell\'s own stay, marked offline, else the offline error', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  h.hidden = true;
  h.source.start(h.feed);
  h.feed.push(view([reminder('rem-c1')]));
  await flush();
  h.listen();
  h.hidden = false;
  h.source.addFailure('switch-failed', '没切换成');
  h.source.stop();
  assert.deepEqual(h.withdrawn.at(-1), ['rem-c1']);
  assert.deepEqual(h.cards.map((c) => c.title), ['没切换成']);
  assert.equal(h.pushes.at(-1)!.offline, true);
  h.feed.push(view([approval('a9')]));
  assert.equal(h.card('a9'), undefined, 'a stopped source takes no stack');
  t.mock.timers.tick(30_000);
  assert.deepEqual(h.pushes.at(-1), { error: { code: 'offline', detail: '后台服务未运行' } });
});

test('a failure her panels would hide is told once, by a notification; with 使用系统通知 off it stays a card', () => {
  const h = new Harness();
  const told = () => [h.posted.splice(0).map((n) => n.text), h.cards.map((c) => c.title)];
  h.source.addFailure('switch-failed', '没切换成');
  assert.deepEqual(told(), [[], ['没切换成']]);
  for (const covered of ['hidden', 'fullscreen'] as const) {
    h[covered] = true;
    h.source.addFailure('switch-failed', '又没切换成');
    assert.deepEqual(told(), [['又没切换成'], []], covered);
    h[covered] = false;
  }
  h.hidden = true;
  h.source.speechFailed('{"reason":"timeout"}');
  assert.equal(h.source.notificationPath(h.posted[0]!.id), '/features?item=tts');
  h.source.setVoiceState({ state: 'ready' });
  h.source.stop();
  h.posted = [];
  h.systemNotes = false;
  h.source.addFailure('switch-failed', '还是没切换成');
  assert.deepEqual(told(), [[], ['还是没切换成']]);
});

test('a failure whose notification the system did not show stays a card', async () => {
  const h = new Harness();
  h.hidden = true;
  h.granted = false;
  h.source.addFailure('switch-failed', '没切换成');
  h.source.speechFailed('{"reason":"timeout"}');
  await flush();
  assert.deepEqual(h.cards.map((c) => c.title || c.code), ['timeout', '没切换成']);
  assert.equal(h.posted.length, 2);
});

test('the recognition model ask stays until 下载 or 以后再说; its result leaves by itself', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = new Harness();
  let downloads = 0;
  h.source.onVoiceDownload = () => { downloads += 1; };
  const phase = () => h.card('voice-hint')?.phase;
  h.source.setVoiceHint({ kind: 'downloadAsk', bytes: 239_549_735, source: 'huggingface.co' });
  t.mock.timers.tick(600_000);
  h.source.setVoiceHint(null);
  assert.equal(phase(), 'download_ask');
  h.source.decide('voice-hint');
  h.source.setVoiceHint({ kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: 239 });
  assert.equal(phase(), undefined, 'its progress is in the downloads window');
  assert.equal(downloads, 1);
  h.source.setVoiceHint({ kind: 'downloaded' });
  assert.equal(phase(), 'downloaded');
  t.mock.timers.tick(2_500);
  assert.equal(phase(), undefined);
  h.source.setVoiceHint({ kind: 'downloadAsk', bytes: null, source: 'apple' });
  h.source.collapse('voice-hint');
  assert.equal(phase(), undefined);
});

test('a failed model download on screen tells its reason in the language chosen later', async (t) => {
  t.after(() => i18n.changeLanguage('zh-Hans'));
  const h = new Harness();
  for (const [code, key] of [['disk_space', 'cards.base.failures.disk_space'], ['locale_unsupported', 'pushToTalk.fetchFailed.locale_unsupported'], ['helper_gone', 'downloadError']] as const) {
    await i18n.changeLanguage('zh-Hans');
    h.source.setVoiceHint({ kind: 'downloadFailed', code });
    const before = h.card('voice-hint')?.text;
    await i18n.changeLanguage('en');
    assert.equal(h.card('voice-hint')?.text, i18n.t(`appCommon:${key}`), code);
    assert.notEqual(h.card('voice-hint')?.text, before, code);
  }
});

test('the ask for the voice model says once that it replaces the tier no longer offered', () => {
  const h = new Harness(), ask = { reason: 'base_absent', bytes_total: 790_000_000, sources: ['huggingface.co'] };
  const words = { size: '790 MB', sources: 'Hugging Face' };
  h.source.setVoiceState({ ...ask, retired: true });
  assert.equal(h.card('voice-base')?.text, i18n.t('appCommon:cards.base.askTextRetired', words));
  h.source.setVoiceState({ ...ask, retired: false });
  assert.equal(h.card('voice-base')?.text, i18n.t('appCommon:cards.base.askText', words));
});

test('稍后再说 on the ask for a voice model holds while agentd restarts and says something else in between', () => {
  const h = new Harness();
  const phase = () => h.card('voice-base')?.phase;
  for (const ask of [{ reason: 'breeze_model_absent' }, { reason: 'base_absent', bytes_total: 5e8, sources: [] }]) {
    h.source.setVoiceState(ask);
    assert.equal(phase(), 'download_ask');
    h.source.setVoiceState({ ...ask, muted: true });
    assert.equal(phase(), undefined);
    h.source.setVoiceState({ reason: 'base_downloading', muted: true, fraction: 0.25 });
    assert.equal(phase(), undefined);
    h.source.setVoiceState({ ...ask, muted: false });
    assert.equal(phase(), 'download_ask');
    h.source.collapse('voice-base');
    h.source.setVoiceState({ state: 'probing', reason: null });
    h.source.setVoiceState(ask);
    assert.equal(phase(), undefined);
  }
  h.source.setVoiceState({ reason: 'breeze_model_absent' });
  assert.equal(phase(), undefined, 'the answer to one ask is kept past the other');
});
