import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecentAnnouncements } from '../src/common/recent-announcements.ts';

const announce = (seq: number, extra: Record<string, unknown> = {}) => ({ event: 'announce', id: String(seq),
  data: JSON.stringify({ seq, level: 'P2', kind: 'session_done', headline: `第 ${seq} 条`, speak: false, ...extra }) });
const at = (h: number, m: number) => new Date(2026, 10, 20, h, m).getTime();

test('recent: a terminal takes back the earlier entries of its slot (session, else project, else kind), never a terminal', () => {
  const r = new RecentAnnouncements();
  r.receive(announce(1, { session_id: 's1', state: 'progress' }), at(9, 0));
  r.receive(announce(2, { session_id: 's2', state: 'progress' }), at(9, 0));
  r.receive(announce(3, { project: 'p', state: 'progress' }), at(9, 0));
  r.receive(announce(4, { kind: 'brief', state: 'progress' }), at(9, 0));
  r.receive(announce(5, { session_id: 's1' }), at(9, 0));
  r.receive(announce(6, { session_id: 's1', state: 'terminal' }), at(9, 0));
  assert.deepEqual(r.rows().map((x) => x.id), ['announce-6', 'announce-4', 'announce-3', 'announce-2']);
  r.receive(announce(10, { project: 'q', state: 'progress' }), at(9, 0));
  r.receive(announce(7, { session_id: 's1', state: 'terminal' }), at(9, 0));
  r.receive(announce(8, { project: 'p', state: 'terminal' }), at(9, 0));
  r.receive(announce(9, { kind: 'brief', state: 'terminal' }), at(9, 0));
  assert.deepEqual(r.rows().map((x) => x.id), ['announce-9', 'announce-8', 'announce-7', 'announce-10', 'announce-6', 'announce-2']);
});
