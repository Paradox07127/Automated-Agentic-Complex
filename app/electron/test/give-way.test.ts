import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CaptureHider } from '../src/common/give-way.ts';
import { KeepClearState } from '../src/common/keepclear.ts';
import { attentionSample } from './fake-helper.ts';

const captured = (h: CaptureHider, screenCaptured: boolean | null, hidden: boolean) =>
  h.sampled(attentionSample({ screenCaptured }), hidden, () => true);
const called = (h: CaptureHider, callApp: boolean | null, blocked: boolean) =>
  h.sampled(attentionSample({ callApp, screenCaptured: null }), blocked, () => true);

test('an unread capture keeps the last read one, so unmuting during a share does not show her', () => {
  const h = new CaptureHider();
  assert.deepEqual(captured(h, true, false), { hide: true });
  assert.equal(captured(h, null, true), null);
  assert.deepEqual(captured(h, false, true), { hide: false });
});

test('a capture that starts while the user hid her hides her when she would come back; the user showing her during one keeps her', () => {
  const h = new CaptureHider();
  assert.equal(captured(h, true, true), null);
  assert.deepEqual(captured(h, true, false), { hide: true });
  h.userSet();
  assert.equal(captured(h, true, false), null);
  assert.equal(captured(h, false, true), null, 'the capture ending does not undo the user\'s hide');
});

test('a call app on the microphone hides her once and its end shows her; shown by the user she stays for that call only', () => {
  const h = new CaptureHider();
  assert.deepEqual([called(h, true, false), called(h, null, true), called(h, false, true)], [{ hide: true }, null, { hide: false }]);
  assert.deepEqual(called(h, true, false), { hide: true });
  h.userSet();
  assert.deepEqual([called(h, true, false), captured(h, true, false), called(h, false, false), captured(h, false, false)], [null, null, null, null]);
  assert.deepEqual(called(h, true, false), { hide: true });
});

test('a call that starts while she cannot be hidden hides her as soon as she can', () => {
  const h = new CaptureHider();
  assert.deepEqual([called(h, true, true), called(h, true, false)], [null, { hide: true }]);
});

test('shown by the user during a call that began while they had hidden her, she stays', () => {
  const h = new CaptureHider();
  h.userSet();
  assert.equal(called(h, true, true), null);
  h.userSet();
  assert.equal(called(h, true, false), null);
});

test('with the setting off neither a recording nor a call hides her', () => {
  const h = new CaptureHider();
  assert.equal(h.sampled(attentionSample({ callApp: true, screenCaptured: true }), false, () => false), null);
});

test('she does not walk off a text field while the user types in it, and does once the typing pauses', () => {
  const s = new KeepClearState(), field = { x: 0, y: 0, w: 300, h: 24 };
  const at = (now: number, keyIdle: number) => s.update([{ kind: 'text_input', frame: field }], { x: 100, y: 0, w: 100, h: 400 }, keyIdle, false, now, 1);
  assert.deepEqual([at(0, 0.1), at(5, 0.1)], [null, null]);
  const out = at(6, 5);
  assert.deepEqual(typeof out === 'object' && out?.send.rects, [field]);
});

test('a field asks her to move only once her last walk is 8 s over; a dialog does not wait', () => {
  const s = new KeepClearState(), body = { x: 0, y: 0, w: 100, h: 400 };
  const asked = (kind: 'text_input' | 'dialog', x: number, now: number) =>
    s.update([{ kind, frame: { x, y: 0, w: 60, h: 24 } }], body, 60, false, now, 1) !== null;
  asked('text_input', 0, 0);
  assert.equal(asked('text_input', 0, 2), true);
  s.walk('started', 2);
  assert.deepEqual([asked('text_input', 40, 12), asked('dialog', 40, 12)], [false, true], 'while she walks');
  s.walk('ended', 20);
  assert.deepEqual([asked('text_input', 90, 27), asked('text_input', 90, 28)], [false, true], 'after it');
});
