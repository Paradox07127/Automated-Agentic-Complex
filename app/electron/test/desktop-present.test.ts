// Panel presentation in the follower (src/common/desktop-follow.ts): a presented panel is held until her stroke or 3.5 s after its
// `open`, and its close is done at her stroke, 1.5 s after it, or when the panel went.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnchorPayload, PanelKind, UserOffset } from '../src/common/desktop-layout.ts';
import { DesktopFollow, type FollowPanel, type OffsetStore, PRESENT_OPEN_WAIT } from '../src/common/desktop-follow.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const body = r(600, 100, 200, 400);

/** An offset store that keeps nothing across launches. */
function memoryStore(): OffsetStore {
  const saved = new Map<PanelKind, UserOffset>();
  return { get: (k) => saved.get(k) ?? null, set: (k, o) => { saved.set(k, o); }, clear: (k) => { saved.delete(k); } };
}

class Panel implements FollowPanel {
  isShown = true;
  isFrozen = false;
  isKey = false;
  contentSize = { w: 380, h: 200 };
  cardInsets = null;
  moves: Rect[] = [];
  move(frame: Rect) { this.moves.push(frame); }
  pushAnchor(_anchor: AnchorPayload) {}
  takeKey() {}
  releaseKey() {}
}

function setup(reaches = true) {
  const b = new Panel();
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  const presents: string[] = [], closed: string[] = [];
  f.onPresent = (token, side, open) => {
    presents.push(`${token} ${side} ${open ? 'open' : 'close'}`);
    return reaches;
  };
  f.onPresentClosed = (kind) => closed.push(kind);
  const tick = (now: number) => f.tick({ body, bodyAt: now, hidden: false, frontFullscreen: false, dragging: false, now, screens: [main],
    placement: null, figure: 'si/default', visual: null }, { x: 0, y: 0 });
  return { b, f, presents, closed, tick };
}

test('without her stroke the panel shows anyway after 3.5 s; one whose open did not reach her shows at once', () => {
  const late = setup();
  late.f.present('bubble', 't1');
  late.tick(0);
  late.tick(PRESENT_OPEN_WAIT - 0.1);
  assert.deepEqual(late.b.moves, []);
  late.tick(PRESENT_OPEN_WAIT);
  assert.equal(late.b.moves.length, 1);
  const lost = setup(false);
  lost.f.present('bubble', 't1');
  lost.tick(0);
  assert.deepEqual(lost.presents, ['t1 right open']);
  assert.equal(lost.b.moves.length, 1);
});

test('a present whose open has not gone out is dropped by a dismiss; an opened one whose panel went sends close', () => {
  const early = setup();
  early.b.isShown = false;
  early.f.present('bubble', 't1');
  early.tick(0);
  assert.equal(early.f.dismissPresent('bubble'), false);
  assert.deepEqual(early.presents, []);
  const went = setup();
  went.f.present('bubble', 't1');
  went.tick(0);
  went.b.isShown = false;
  went.tick(0.1);
  assert.deepEqual(went.presents, ['t1 right open', 't1 right close']);
  assert.deepEqual(went.closed, []);
  assert.equal(went.f.dismissPresent('bubble'), false);
});
