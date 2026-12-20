// src/common/give-way.ts: the user's screen targets to keep clear and the screen-capture hide.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample } from '../src/common/attention.ts';
import { FullscreenHider } from '../src/common/give-way.ts';

// ---- Screen capture

const sample = (over: Partial<AttentionSample> = {}): AttentionSample => ({
  ts: 0, front: { app: 'X', bundleId: 'x', pid: 702, windowId: 1, title: null, urlHost: null }, frontIncognito: false, mouse: null,
  idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false, cameraActive: false, micActive: false,
  userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: false, screenMode: null,
  edge: null, frontBounds: null, ...over,
});

function hider() {
  const h = new FullscreenHider();
  let hideOnCapture = true, reads = 0;
  const config = { hideOnScreenCapture: () => { reads += 1; return hideOnCapture; } };
  return {
    h, set hideOnCapture(v: boolean) { hideOnCapture = v; }, get reads() { return reads; },
    run: (s: Partial<AttentionSample>, o: { hidden?: boolean } = {}) => h.sampled(sample(s), o.hidden ?? false, config),
  };
}

test('a screen capture counts only while hide_on_screen_capture is on', () => {
  const off = hider();
  off.hideOnCapture = false;
  assert.equal(off.run({ screenCaptured: true }), null);
  const none = hider();
  assert.equal(none.run({ screenCaptured: false }), null);
  assert.equal(none.reads, 0);
  assert.deepEqual(hider().run({ screenCaptured: true }), { hide: true });
});

test('an unread capture keeps the last read one, so unmuting during a share does not show her', () => {
  const t = hider();
  assert.deepEqual(t.run({ screenCaptured: true }), { hide: true });
  assert.equal(t.run({ screenCaptured: null, micActive: true }, { hidden: true }), null);
  assert.equal(t.h.hidden, true);
  assert.deepEqual(t.run({ screenCaptured: false }, { hidden: true }), { hide: false });
});

test('a capture that starts while she is hidden for another reason hides her once that reason shows her', () => {
  const t = hider();
  assert.equal(t.run({ screenCaptured: true }, { hidden: true }), null);
  assert.equal(t.run({ screenCaptured: true }, { hidden: true }), null);
  t.h.userSet();
  assert.deepEqual(t.run({ screenCaptured: true }), { hide: true });
  // Shown again by the user after that hide: theirs.
  t.h.userSet();
  assert.equal(t.run({ screenCaptured: true }), null);
  const ended = hider();
  ended.run({ screenCaptured: true }, { hidden: true });
  assert.equal(ended.run({ screenCaptured: false }), null);
  assert.equal(ended.run({ screenCaptured: false }), null);
});

test('a hide or show by the user during a capture is theirs; the capture ending does not undo it', () => {
  const t = hider();
  t.run({ screenCaptured: true });
  t.h.userSet();
  assert.equal(t.h.hidden, false);
  assert.equal(t.run({ screenCaptured: false }, { hidden: true }), null);
});
