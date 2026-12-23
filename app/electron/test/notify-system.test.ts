import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Inbox } from '../src/common/menus.ts';
import type { NoteContent, SystemNote } from '../src/common/notify.ts';
import { StackSource } from '../src/common/stack-source.ts';
import { SystemNotifier } from '../src/main/notify/system.ts';

/** Records what is done to it; `emit` stands in for the system. */
class FakeNote {
  listeners = new Map<string, ((event: unknown, error: string) => void)[]>();
  readonly content: NoteContent;
  constructor(content: NoteContent) { this.content = content; }
  on(event: string, listener: (event: unknown, error: string) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  show() {}
  close() {}
  emit(event: string, detail: unknown = {}, error = '') {
    for (const l of this.listeners.get(event) ?? []) l(detail, error);
  }
}

class Harness {
  notes: FakeNote[] = [];
  opened: string[] = [];
  paths = new Map<string, string>();
  path = (id: string): string | null => this.paths.get(id) ?? null;
  /** Whether the system's notification setting reads as allowed. */
  granted = true;
  /** The inbox reads asked of agentd. */
  reads: unknown[] = [];
  recent = new Inbox({ json: async (_method, _path, body) => { this.reads.push(body); return { status: 200, body: { session_id: null } }; } }, () => {});
  notifier = new SystemNotifier({
    supported: () => true,
    granted: async () => this.granted,
    create: (content) => {
      const n = new FakeNote(content);
      n.show = () => n.emit('show');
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

test('click: its 最近消息 entry first, marked read, selecting its session; one without a session or gone falls through', async () => {
  const h = new Harness();
  const row = (seq: number, session: string | null) => ({ id: `announce-${seq}`, text: `第 ${seq} 条`, at: 0, session_id: session, unread: true });
  h.recent.receive({ event: 'inbox', id: '1', data: JSON.stringify({ seq: 1, unread: null, recent: [row(2, null), row(1, 's 1')] }) });
  await h.notifier.post(note({ id: 'announce-1', sessionId: 'other', traceId: 't-1' }));
  await h.notifier.post(note({ id: 'announce-2', traceId: 't-2' }));
  await h.notifier.post(note({ id: 'announce-3', sessionId: 's-3' }));
  h.paths.set('announce-1', '/home');
  for (const n of h.notes) n.emit('click', {});
  assert.deepEqual(h.opened, ['/tasks?sel=s%201&focus=task-s%201', '/diag?tab=turns&turn=t-2',
    '/tasks?sel=s-3&focus=task-s-3']);
  assert.deepEqual(h.reads, [{ id: 'announce-1' }, { id: 'announce-2' }, { id: 'announce-3' }]);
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
    avatarHidden: () => true, frontFullscreen: () => false, remindersRoute: () => '/home', playSound: () => {}, notifier: h.notifier,
  });
  source.start(f.source);
  f.push(stack([{ id: 'announce-7', kind: 'reminder', text: '提醒你：喝水', commitment: 'c1' }]));
  for (let i = 0; i < 200 && !calls.some((c) => c.startsWith('POST')); i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST /stack/cards/announce-7/presented {"posted":false}']);
});
