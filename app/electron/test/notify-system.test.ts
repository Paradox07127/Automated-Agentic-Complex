import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Inbox } from '../src/common/menus.ts';
import type { NoteContent, SystemNote } from '../src/common/notify.ts';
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
  closed = 0;
  close() { this.closed += 1; }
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
  granted: boolean | null = true;
  /** Whether the system shows a note at once, without the test's `emit`. */
  shows = true;
  /** The inbox reads asked of agentd. */
  reads: unknown[] = [];
  recent = new Inbox({ json: async (_method, _path, body) => { this.reads.push(body); return { status: 200, body: { session_id: null } }; } }, () => {});
  notifier = new SystemNotifier({
    supported: () => true,
    granted: async () => {
      if (this.granted === null) throw new Error('helper gone');
      return this.granted;
    },
    create: (content) => {
      const n = new FakeNote(content);
      n.show = () => { if (this.shows) n.emit('show'); };
      this.notes.push(n);
      return n;
    },
    notificationPath: (id) => this.path(id),
    openMain: (route) => this.opened.push(route),
    recent: this.recent,
  });
}

const note = (o: Partial<SystemNote> = {}): SystemNote => ({
  id: 'announce-1', kind: 'done', text: '周报整理好了', sound: false, sessionId: null, ...o,
});

test('click: its 信箱 entry first, marked read, selecting its session; one without a session or gone falls through', async () => {
  const h = new Harness();
  const row = (seq: number, session: string | null) => ({ id: `announce-${seq}`, text: `第 ${seq} 条`, at: 0, session_id: session, unread: true });
  h.recent.receive({ event: 'inbox', id: '1', data: JSON.stringify({ seq: 1, unread: null, recent: [row(2, null), row(1, 's 1')] }) });
  await h.notifier.post(note({ id: 'announce-1', sessionId: 'other' }));
  await h.notifier.post(note({ id: 'announce-2' }));
  await h.notifier.post(note({ id: 'announce-3', sessionId: 's-3' }));
  h.paths.set('announce-1', '/home');
  for (const n of h.notes) n.emit('click', {});
  assert.deepEqual(h.opened, ['/tasks?sel=s%201&focus=task-s%201', '/home', '/tasks?sel=s-3&focus=task-s-3']);
  assert.deepEqual(h.reads, [{ id: 'announce-1' }, { id: 'announce-2' }, { id: 'announce-3' }]);
});

test('a notification the system would not show is reported unposted, so agentd keeps its card', async () => {
  const h = new Harness();
  h.granted = false;
  assert.equal(await h.notifier.post(note()), false);
});

test('a notification taken back or closed before it showed is answered, and agentd keeps no card for it', async () => {
  const h = new Harness();
  h.shows = false;
  const withdrawn = h.notifier.post(note({ id: 'announce-1' })), closed = h.notifier.post(note({ id: 'announce-2' })), failed = h.notifier.post(note({ id: 'announce-3' }));
  h.notifier.withdraw(['announce-1']);
  h.notes[1]!.emit('close');
  h.notes[2]!.emit('failed');
  assert.deepEqual(await Promise.all([withdrawn, closed, failed]), [true, true, false]);
});

test('one posted again takes the place of the one before, whose late events leave it', async () => {
  const h = new Harness();
  await h.notifier.post(note());
  await h.notifier.post(note());
  const [first, second] = h.notes;
  first!.emit('close');
  h.notifier.withdraw(['announce-1']);
  assert.deepEqual([first!.closed, second!.closed], [1, 1]);
});

test('a permission that cannot be read counts as not given, also when the system refuses the notification first', async () => {
  const h = new Harness();
  h.granted = null;
  h.shows = false;
  const posted = h.notifier.post(note());
  await new Promise(setImmediate);
  h.notes[0]!.emit('failed');
  assert.equal(await posted, false);
});
