// System notifications (src/common/notify.ts, src/main/notify/system.ts) and their clicks, over fake
// notifications: no test posts a real one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Inbox } from '../src/common/menus.ts';
import { type SystemNote, StackSource } from '../src/common/stack-source.ts';
import type { NoteContent } from '../src/common/notify.ts';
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

test('with StackSource: a hidden avatar\'s reminder goes to a notification, is seen once shown, and its click opens the reminders', async () => {
  const h = new Harness();
  const calls: string[] = [];
  const source = new StackSource({
    request: async (method, path) => {
      calls.push(`${method} ${path}`);
      return { status: 200, body: '{}' };
    },
    notify: () => ({ modes: { reminder: 'sound', error: 'card' }, systemNotifications: true }),
    avatarHidden: () => true, frontFullscreen: () => false, playSound: () => {}, notifier: h.notifier,
  });
  h.path = (id) => source.notificationPath(id);
  assert.equal(source.announce(JSON.stringify({ seq: 7, speak: false, level: 'P2', kind: 'reminder_due', headline: '喝水', origin: 'c1', commitment_revisions: { c1: 2 }, silent: true })), true);
  assert.equal(source.announce(JSON.stringify({ seq: 8, speak: false, level: 'P1', kind: 'task', headline: '构建失败', session_id: 's-1', trace_id: 't-9' })), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.notes.map((n) => n.content), [
    { id: 'announce-7', title: '提醒', body: '喝水', groupId: 'notify_reminder', silent: true },
    { id: 'announce-8', title: '出错', body: '构建失败', groupId: 'notify_error', silent: true },
  ]);
  assert.deepEqual(calls, ['POST /commitments/c1/seen']);
  h.notes[0]!.emit('click', {});
  h.notes[1]!.emit('click', {});
  assert.deepEqual(h.opened, ['/overview?focus=reminders', '/diag?tab=turns&turn=t-9']);
  assert.equal(source.announce(JSON.stringify({ seq: 9, speak: false, level: 'P1', kind: 'task', headline: '又失败了' })), true);
  await new Promise((r) => setImmediate(r));
  // agentd gone: the notifications still up are taken back.
  source.stop();
  assert.deepEqual(h.notes.map((n) => n.closed), [0, 0, 1]);
});

test('with StackSource: a hidden avatar\'s reminder the system would not show is not seen, stays due, and takes its card for when she is back', async () => {
  const h = new Harness();
  h.granted = false;
  const calls: string[] = [];
  let hidden = true;
  const source = new StackSource({
    request: async (method, path) => {
      calls.push(`${method} ${path}`);
      if (path === '/commitments?state=armed&state=triggered&state=fulfilled&state=cancelled') {
        return { status: 200, body: JSON.stringify({ commitments: [{ id: 'c1', text: '喝水', due_at: 1, state: 'triggered', revision: 2 }] }) };
      }
      return { status: 404, body: '{"error":"not_found"}' };
    },
    notify: () => ({ modes: { reminder: 'card' }, systemNotifications: true }),
    avatarHidden: () => hidden, frontFullscreen: () => false, playSound: () => {}, notifier: h.notifier,
  });
  assert.equal(source.announce(JSON.stringify({ seq: 7, speak: true, level: 'P0', kind: 'reminder_due', headline: '提醒你：喝水', origin: 'c1', commitment_revisions: { c1: 2 } })), true);
  // No poll runs while she is hidden; the refused post reads the list itself.
  for (let i = 0; i < 200 && source.entryOf('rem-c1') === undefined; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(source.entryOf('rem-c1'), 'the listed reminder waits on the stack');
  assert.equal(h.notes.length, 1, 'shown, but its show is no proof it reached the user');
  assert.deepEqual(calls.filter((c) => c.endsWith('/seen')), []);
  hidden = false;
  const card = source.snapshot().cards.find((c) => c.id === 'rem-c1');
  // The page that draws it reports it seen (useSeenReceipt) by this commitment id.
  assert.equal(card?.commitment_id, 'c1');
  assert.deepEqual(card?.commitment_revisions, { c1: 2 });
  assert.deepEqual(calls.filter((c) => c.endsWith('/seen')), []);
});
