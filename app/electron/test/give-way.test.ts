import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FullscreenHider } from '../src/common/give-way.ts';
import { attentionSample } from './fake-helper.ts';

const captured = (h: FullscreenHider, screenCaptured: boolean | null, hidden: boolean) =>
  h.sampled(attentionSample({ screenCaptured }), hidden, () => true);

test('an unread capture keeps the last read one, so unmuting during a share does not show her', () => {
  const h = new FullscreenHider();
  assert.deepEqual(captured(h, true, false), { hide: true });
  assert.equal(captured(h, null, true), null);
  assert.deepEqual(captured(h, false, true), { hide: false });
});

test('a capture that starts while the user hid her hides her when she would come back; the user showing her during one keeps her', () => {
  const h = new FullscreenHider();
  assert.equal(captured(h, true, true), null);
  assert.deepEqual(captured(h, true, false), { hide: true });
  h.userSet();
  assert.equal(captured(h, true, false), null);
  assert.equal(captured(h, false, true), null, 'the capture ending does not undo the user\'s hide');
});
