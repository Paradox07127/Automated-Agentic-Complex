// `attention_side` with source focus (src/common/focus-side.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FOCUS_SIDE, FocusSide } from '../src/common/focus-side.ts';

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
/** Her body 160 × 400 with its centre at (700, 300). */
const body = r(620, 100, 160, 400);
const farLeft = r(0, 100, 300, 400);
const farRight = r(1200, 100, 300, 400);
const near = r(820, 100, 100, 400);

test('a far window turns her once after three seconds', () => {
  const focus = new FocusSide();
  assert.equal(focus.sample(1, farLeft, body, 0), null);
  assert.equal(focus.sample(1, farLeft, body, FOCUS_SIDE.dwell - 0.1), null);
  assert.equal(focus.sample(1, farLeft, body, FOCUS_SIDE.dwell), 'left');
  assert.equal(focus.sample(1, farLeft, body, 10), null, 'once per focus');
  assert.equal(focus.sample(2, farRight, body, 11), null);
  assert.equal(focus.sample(2, farRight, body, 14), null, 'less than `interval` after the last turn');
  assert.equal(focus.sample(1, farLeft, body, FOCUS_SIDE.dwell + FOCUS_SIDE.interval), null);
  assert.equal(focus.sample(1, farLeft, body, 2 * FOCUS_SIDE.dwell + FOCUS_SIDE.interval), 'left');
});

test('a near window or a quick switch turns her not', () => {
  const focus = new FocusSide();
  assert.equal(focus.sample(1, near, body, 0), null);
  assert.equal(focus.sample(1, near, body, 5), null, 'its centre is 170 pt from hers');
  assert.equal(focus.sample(2, farLeft, body, 6), null);
  assert.equal(focus.sample(3, farLeft, body, 8), null);
  assert.equal(focus.sample(2, farLeft, body, 10), null, 'back to 2 counts afresh');
  assert.equal(focus.sample(2, null, body, 20), null, 'no frame, no side');
});

test('only a switch to another window turns her: her walk and a moved window do not', () => {
  const focus = new FocusSide();
  assert.equal(focus.sample(1, farRight, body, 0), null);
  assert.equal(focus.sample(1, farRight, body, 3), 'right');
  /** Centre (1680, 300): 330 pt right of the window's. */
  const walked = r(1600, 100, 160, 400);
  for (const t of [200, 260, 400]) assert.equal(focus.sample(1, farRight, walked, t), null, 'she walked past it');
  for (const t of [500, 560]) assert.equal(focus.sample(1, farLeft, body, t), null, 'it moved to her other side');
  const late = new FocusSide();
  assert.equal(late.sample(1, near, body, 0), null);
  assert.equal(late.sample(1, near, body, 3), null, 'near when it settled');
  assert.equal(late.sample(1, near, walked, 10), null, 'far only because she walked');
});

test('typing turns her to the focused window at most every three minutes, counted from either turn', () => {
  const focus = new FocusSide();
  assert.equal(focus.typing(0), null, 'no focused window yet');
  focus.sample(1, near, body, 0);
  assert.equal(focus.typing(1), 'right');
  assert.equal(focus.typing(1 + FOCUS_SIDE.interval - 1), null);
  assert.equal(focus.typing(1 + FOCUS_SIDE.interval), 'right');
  const switched = new FocusSide();
  switched.sample(1, farLeft, body, 0);
  assert.equal(switched.sample(1, farLeft, body, 3), 'left');
  assert.equal(switched.typing(4), null, 'a window turn 1 s ago');
  assert.equal(switched.typing(3 + FOCUS_SIDE.interval), 'left');
});

test('an unavailable host does not consume the current focus or typing signal', () => {
  const focus = new FocusSide();
  focus.sample(1, farLeft, body, 0);
  assert.equal(focus.sample(1, farLeft, body, 3, () => false), null);
  assert.equal(focus.sample(1, farLeft, body, 5), 'left');
  assert.equal(focus.sample(1, farLeft, body, 6), null);
  const typed = new FocusSide();
  typed.sample(1, farLeft, body, 0);
  assert.equal(typed.typing(1, () => false), null);
  assert.equal(typed.typing(2), 'left');
  assert.equal(typed.typing(3), null);
});
