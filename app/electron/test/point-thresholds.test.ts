// The distance thresholds written in points, on a display of 2 placement units a point (Windows at 200 %, where the
// placement space is physical pixels): each holds the same visual distance as at 1 (macOS).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AnchorInput, AnchorTracker, walkStep } from '../src/common/desktop-anchor.ts';
import { DesktopFollow, type FollowPanel, followRadius, headRadius, memoryOffsets } from '../src/common/desktop-follow.ts';
import { aimTriangle, DOCK_IDLE, dockStep } from '../src/common/desktop-hover.ts';
import { anchorPayload, type AnchorPayload, keepOut, place, type PanelRequest, ZERO_INSETS } from '../src/common/desktop-layout.ts';
import { feedRects } from '../src/common/give-way.ts';
import { KeepClearState, keepClearId, NearClickCells, NearClickCount } from '../src/common/keepclear.ts';
import { defaultAnchor, defaultOrigin, type Rect, type ScreenInfo } from '../src/common/placement.ts';

const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const main: ScreenInfo = { id: 1, frame: r(0, 0, 1512, 982), visibleFrame: r(0, 0, 1512, 957) };
const body = r(600, 100, 200, 400);

test('keepclear: the margin, the near distance, the id grid and the near-click cells go by the display\'s scale', () => {
  // 12 off her: outside the 8 margin at scale 1, inside it at scale 2.
  const rect = { kind: 'text_input' as const, frame: r(112, 0, 10, 10) };
  const state = new KeepClearState();
  assert.equal(state.update([rect], r(0, 0, 100, 100), 10, false, 0, 2), null);
  assert.deepEqual(state.update([rect], r(0, 0, 100, 100), 10, false, 2, 2),
    { send: { id: keepClearId([rect], 2), kind: 'text_input', rects: [rect.frame] } });
  const at = (x: number) => ({ kind: 'caret' as const, frame: r(x, 0, 4, 4) });
  assert.notEqual(keepClearId([at(0)], 1), keepClearId([at(24)], 1));
  assert.equal(keepClearId([at(0)], 2), keepClearId([at(24)], 2));
  const count = new NearClickCount();
  count.click(0, { x: 250, y: 50 }, r(0, 0, 100, 100), false, 2);
  assert.equal(count.count(0), 1);
  const cells = new NearClickCells();
  for (const t of [0, 1, 2]) cells.record({ x: 60, y: 10 }, t, 2);
  assert.deepEqual(cells.rects(3), [r(0, 0, 100, 100)]);
});

test('give-way: the document-view size and the caret\'s growth go by the display\'s scale', () => {
  const hr = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const out = feedRects({ focus: { pid: 1, frame: hr(0, 0, 1200, 300), caret: hr(100, 100, 2, 20), editable: true },
    buttons: [], banners: [], ime: [], reflex: null }, 900, (y) => y, 2);
  assert.deepEqual(out, [{ kind: 'text_input', frame: r(0, 0, 1200, 300) }, { kind: 'caret', frame: r(-20, 84, 242, 52) }]);
});

test('placement: the default window\'s margin and the default anchor\'s inset go by the display\'s scale', () => {
  assert.deepEqual(defaultOrigin({ w: 100, h: 100 }, [main], 2), { x: 1512 - 48 - 100, y: 48 });
  assert.deepEqual(defaultAnchor(main.visibleFrame, 2), { x: 1512 - 400, y: 0 });
});

test('desktop-hover: the card\'s pad and the safe triangle\'s buffer go by the display\'s scale', () => {
  const b = r(0, 0, 100, 300), card = r(140, 100, 60, 100);
  assert.deepEqual(aimTriangle({ x: 90, y: 150 }, b, card, 2), [{ x: 90, y: 150 }, { x: 140, y: 92 }, { x: 140, y: 208 }]);
  // 5 right of the card: outside a 3 pad, inside a 6 one.
  const open = { ...DOCK_IDLE, phase: 'open' as const, exit: { x: 90, y: 150 }, last: { x: 205, y: 150 }, movedAt: 0 };
  const next = dockStep(open, { p: { x: 205, y: 150 }, enter: false, keep: false, body: b, dock: card, blocked: false, held: false, unit: 2 }, 1);
  assert.equal(next.phase, 'open');
});

test('desktop-layout: the gap, the keep-out margin and the room\'s edge go by the display\'s scale', () => {
  const bubble: PanelRequest = { kind: 'bubble', size: { w: 380, h: 200 }, cardInsets: ZERO_INSETS, visible: true };
  assert.deepEqual(keepOut(body, 2), r(584, 84, 232, 432));
  const p = place({ body, screens: [main], requests: [bubble], pixelsPerDip: () => 2 }).placements.bubble!;
  assert.equal(p.side, 'right');
  // Her face's keep-out ends at 760 (60 either side of her head top); the card stands GAP out from it.
  assert.equal(p.frame.x, 776);
  assert.equal(anchorPayload('bubble', p, 'settled', null, [main], () => 2).room.width, 740);
});

class Panel implements FollowPanel {
  isShown = true;
  isFrozen = false;
  isKey = false;
  contentSize = { w: 190, h: 100 };
  cardInsets = ZERO_INSETS;
  move() {}
  pushAnchor(_anchor: AnchorPayload) {}
  takeKey() {}
  releaseKey() {}
}

const sample = (b: Rect, now: number): AnchorInput => ({ body: b, bodyAt: now, hidden: false, frontFullscreen: false, dragging: false, now,
  screens: [main], placement: null, figure: 'si/default', visual: null });

test('desktop-follow: the dead zones and the drop\'s pin distance and largest gap go by the display\'s scale', () => {
  assert.equal(followRadius(100, 2), 96);
  assert.equal(headRadius(100, 2), 32);
  const offsets = memoryOffsets();
  const f = new DesktopFollow({ bubble: new Panel() }, () => {}, () => {}, () => {}, offsets, () => 2);
  f.tick(sample(body, 0), { x: 0, y: 0 });
  // 500 from her box: short of the 800 a pin takes; its 540 gap from her face's keep-out is kept at most 480.
  f.userMoved('bubble', r(1300, 300, 100, 100));
  assert.equal(offsets.get('bubble')?.gap, 480);
});

test('desktop-anchor: her walk step\'s floor goes by the display\'s scale', () => {
  assert.equal(walkStep(100, 2), 24);
  const tracker = new AnchorTracker(() => 2);
  tracker.update(sample(r(0, 0, 100, 200), 0));
  // 18 is past the 12 floor at scale 1, short of 24 at scale 2.
  assert.equal(tracker.update(sample(r(18, 0, 100, 200), 0.1)).phase, 'settled');
});
