// 未读 (src/common/unread-lines.ts): her lines and thoughts the bubble put away unseen, which the status chip opens again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUnread, UNREAD_LIMIT, UnreadLines } from '../src/common/unread-lines.ts';

const line = (n: number) => ({ kind: 'line' as const, id: `l${n}`, text: `第 ${n} 句。还有后半句。` });

test('unread: at most 5, the oldest dropped; the chip sees how many and the newest text', () => {
  const u = new UnreadLines();
  assert.equal(u.view(), null);
  for (let n = 1; n <= 7; n += 1) u.add(line(n));
  assert.equal(UNREAD_LIMIT, 5);
  assert.deepEqual(u.view(), { count: 5, text: '第 7 句。还有后半句。' });
  // The same id again moves to the top without counting twice.
  u.add(line(4));
  assert.deepEqual(u.view(), { count: 5, text: '第 4 句。还有后半句。' });
});

test('unread: each open takes the newest out, until none is left', () => {
  const u = new UnreadLines();
  u.add(line(1));
  u.add({ kind: 'thought', id: 't2', text: '想到一件事。' });
  u.add(line(3));
  assert.deepEqual([u.open(), u.open(), u.open(), u.open()], [line(3), { kind: 'thought', id: 't2', text: '想到一件事。' }, line(1), null]);
  assert.equal(u.view(), null);
});

test('unread: one answered elsewhere drops out; another id leaves the list as it is', () => {
  const u = new UnreadLines();
  u.add(line(1));
  u.add(line(2));
  assert.equal(u.drop('l9'), false);
  assert.equal(u.drop('l2'), true);
  assert.deepEqual(u.view(), { count: 1, text: '第 1 句。还有后半句。' });
});

test('unread: the bubble reports a line or a thought with an id and its text, nothing else', () => {
  assert.deepEqual(parseUnread({ kind: 'thought', id: 't1', text: '想到一件事。' }), { kind: 'thought', id: 't1', text: '想到一件事。' });
  for (const bad of [null, 'l1', { kind: 'card', id: 'c1', text: 'x' }, { kind: 'line', id: '', text: 'x' }, { kind: 'line', id: 'l1', text: '' },
    { kind: 'line', id: 3, text: 'x' }, { kind: 'line', id: 'l1' }]) {
    assert.throws(() => parseUnread(bad), /invalid_args/, JSON.stringify(bad));
  }
});
