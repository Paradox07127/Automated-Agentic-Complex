// System notifications (src/common/notify.ts, src/main/notify/system.ts) and their clicks, over fake
// notifications: no test posts a real one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Inbox } from '../src/common/menus.ts';
import type { NoteContent, SystemNote } from '../src/common/notify.ts';
import { StackSource } from '../src/common/stack-source.ts';
import { SystemNotifier } from '../src/main/notify/system.ts';

/** Records what is done to it; `emit` stands in for the system. */
class FakeNote {
  listeners = new Map<string, ((event: unknown, error: string) => void)[]>();
  shown = 0;
  closed = 0;
  readonly content: NoteContent;
  constructor(content: NoteContent) { this.content = content; }
  on(event: string, listener: (event: unknown, error: string) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  show() { this.shown += 1; }
  close() { this.closed += 1; }
  emit(event: string, detail: unknown = {}, error = '') {
    for (const l of this.listeners.get(event) ?? []) l(detail, error);
  }
}

class Harness {
  supported = true;
  notes: FakeNote[] = [];
  opened: string[] = [];
  paths = new Map<string, string>();
  path = (id: string): string | null => this.paths.get(id) ?? null;
  /** What the fake system does on `show`. */
  answer: 'show' | 'failed' | null = 'show';
  /** Whether the system's notification setting reads as allowed. */
  granted = true;
  /** The inbox reads asked of agentd. */
  reads: unknown[] = [];
  recent = new Inbox({ json: async (_method, _path, body) => { this.reads.push(body); return { status: 200, body: { session_id: null } }; } }, () => {});
  notifier = new SystemNotifier({
    supported: () => this.supported,
    granted: async () => this.granted,
    create: (content) => {
      const n = new FakeNote(content);
      const show = n.show.bind(n);
      n.show = () => {
        show();
        if (this.answer === 'show') n.emit('show');
        if (this.answer === 'failed') n.emit('failed', {}, 'denied');
      };
      this.notes.push(n);
      return n;
    },
    notificationPath: (id) => this.path(id),
    openMain: (route) => this.opened.push(route),
    recent: this.recent,
  });
}

const note = (o: Partial<SystemNote> = {}): SystemNote => ({
  id: 'announce-1', kind: 'done', text: '周报整理好了', sound: false, sessionId: null, traceId: null, commitmentId: null, ...o,
});

test('post: false when the system refused it (notifications turned off) or has no notifications; nothing is made then', async () => {
  const h = new Harness();
  h.answer = 'failed';
  assert.equal(await h.notifier.post(note()), false);
  h.supported = false;
  assert.equal(await h.notifier.post(note({ id: 'announce-2' })), false);
  assert.equal(h.notes.length, 1);
  // A refused one is not held: withdrawing it closes nothing.
  h.notifier.withdraw(['announce-1']);
  assert.equal(h.notes[0]!.closed, 0);
});

test('click: its 最近消息 entry first, marked read, selecting its session; one without a session or gone falls through', async () => {
  const h = new Harness();
  const row = (seq: number, session: string | null) => ({ id: `announce-${seq}`, text: `第 ${seq} 条`, at: 0, session_id: session, unread: true });
  h.recent.receive({ event: 'inbox', id: '1', data: JSON.stringify({ seq: 1, unread: null, recent: [row(2, null), row(1, 's 1')] }) });
  await h.notifier.post(note({ id: 'announce-1', sessionId: 'other', traceId: 't-1' }));
  await h.notifier.post(note({ id: 'announce-2', traceId: 't-2' }));
  await h.notifier.post(note({ id: 'announce-3', sessionId: 's-3' }));
  h.paths.set('announce-1', '/overview?focus=reminders');
  for (const n of h.notes) n.emit('click', {});
  assert.deepEqual(h.opened, ['/overview?sel=s%201&focus=task-s%201', '/diag?tab=turns&turn=t-2',
    '/overview?sel=s-3&focus=task-s-3']);
  assert.deepEqual(h.reads, [{ id: 'announce-1' }, { id: 'announce-2' }, { id: 'announce-3' }]);
});

test('withdraw: closes the held notifications it names, once; a clicked one is no longer held', async () => {
  const h = new Harness();
  await h.notifier.post(note({ id: 'a' }));
  await h.notifier.post(note({ id: 'b' }));
  await h.notifier.post(note({ id: 'c' }));
  h.notes[2]!.emit('click', {});
  h.notifier.withdraw(['a', 'c', 'unknown']);
  h.notifier.withdraw(['a']);
  assert.deepEqual(h.notes.map((n) => n.closed), [1, 0, 0]);
});

/** agentd's stack with `cards`, each sent to a notification while she is hidden. */
const stack = (cards: { id: string; kind: SystemNote['kind']; text: string; session?: string; trace?: string; commitment?: string }[], notes: string[] = []) =>
  JSON.stringify({ cards: cards.map((c) => ({ id: c.id, kind: 'notice', at: 1, title: c.text, presentation: { mode: 'card', system_note: true,
    note: { kind: c.kind, text: c.text, session_id: c.session ?? null, trace_id: c.trace ?? null, commitment_id: c.commitment ?? null } } })),
  history: [], pending_count: 0, notes, now: 0 });

function feed() {
  let push: (data: string) => void = () => {};
  return { source: { subscribe: (on: (e: { event: string; id: null; data: string }) => void) => { push = (data) => on({ event: 'stack', id: null, data }); return () => {}; } },
    push: (data: string) => push(data) };
}

test('with StackSource: a hidden avatar\'s cards agentd sends to notifications are posted, reported, and their clicks open their routes', async () => {
  const h = new Harness();
  const calls: string[] = [];
  const f = feed();
  const source = new StackSource({
    request: async (method, path, body) => {
      calls.push(`${method} ${path} ${JSON.stringify(body ?? null)}`);
      return { status: 404, body: '{}' };
    },
    avatarHidden: () => true, frontFullscreen: () => false, playSound: () => {}, notifier: h.notifier,
  });
  h.path = (id) => source.notificationPath(id);
  source.start(f.source);
  f.push(stack([{ id: 'rem-c1', kind: 'reminder', text: '喝水', commitment: 'c1' }, { id: 'announce-8', kind: 'error', text: '构建失败', session: 's-1', trace: 't-9' }]));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.notes.map((n) => n.content), [
    { id: 'rem-c1', title: '提醒', body: '喝水', groupId: 'notify_reminder', silent: true },
    { id: 'announce-8', title: '出错', body: '构建失败', groupId: 'notify_error', silent: true },
  ]);
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST /stack/cards/rem-c1/presented {"posted":true}',
    'POST /stack/cards/announce-8/presented {"posted":true}']);
  h.notes[0]!.emit('click', {});
  h.notes[1]!.emit('click', {});
  assert.deepEqual(h.opened, ['/overview?focus=reminders', '/diag?tab=turns&turn=t-9']);
  f.push(stack([{ id: 'announce-9', kind: 'error', text: '又失败了' }], ['rem-c1', 'announce-8']));
  await new Promise((r) => setImmediate(r));
  // agentd gone: the notifications still up are taken back.
  source.stop();
  assert.deepEqual(h.notes.map((n) => n.closed), [0, 0, 1]);
});

test('with StackSource: a notification the system would not show is reported unposted, so agentd keeps its card', async () => {
  const h = new Harness();
  h.granted = false;
  const calls: string[] = [];
  const f = feed();
  const source = new StackSource({
    request: async (method, path, body) => {
      calls.push(`${method} ${path} ${JSON.stringify(body ?? null)}`);
      return { status: 404, body: '{}' };
    },
    avatarHidden: () => true, frontFullscreen: () => false, playSound: () => {}, notifier: h.notifier,
  });
  source.start(f.source);
  f.push(stack([{ id: 'announce-7', kind: 'reminder', text: '提醒你：喝水', commitment: 'c1' }]));
  for (let i = 0; i < 200 && !calls.some((c) => c.startsWith('POST')); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.notes.length, 1, 'shown, but its show is no proof it reached the user');
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST /stack/cards/announce-7/presented {"posted":false}']);
});
