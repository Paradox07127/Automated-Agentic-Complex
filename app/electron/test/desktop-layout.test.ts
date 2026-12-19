// The bubble, dock and wheel placement (src/common/desktop-layout.ts) with the cases and values of DesktopLayoutTests, and the
// follower (src/common/desktop-follow.ts) with those of DesktopCoordinatorTests and AvatarAnchorTrackerTests that cover them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AnchorInput, AnchorTracker, placementBox } from '../src/common/desktop-anchor.ts';
import { DesktopFollow, type FollowPanel, memoryOffsets } from '../src/common/desktop-follow.ts';
import {
  ACTS_ROW, anchorPayload, cardIn, fallbackInsets, inside, inset, keepOut, keepOutOf, type LayoutMemory, overlaps, type PanelRequest, place,
  placementToCss, torsoAndFace, wheelFrame, ZERO_INSETS, type AnchorPayload,
} from '../src/common/desktop-layout.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';

/** A 1512 × 982 main display with a 25 pt menu bar, a 1920 × 1080 display to its right, and a portrait display. */
const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const side: ScreenInfo = { id: 2, frame: { x: 1512, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1512, y: 0, w: 1920, h: 1055 } };
const portrait: ScreenInfo = { id: 3, frame: { x: 0, y: 0, w: 1080, h: 1920 }, visibleFrame: { x: 0, y: 0, w: 1080, h: 1895 } };
const bubble: PanelRequest = { kind: 'bubble', size: { w: 380, h: 200 }, cardInsets: ZERO_INSETS, visible: true };
/** DockRoot's column, 180 × 156, in its 16 px padding. */
const dock: PanelRequest = { kind: 'dock', size: { w: 212, h: 188 }, cardInsets: fallbackInsets('dock'), visible: true };
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

function layout(body: Rect | null, o: { screens?: ScreenInfo[]; docked?: 'hidden' | 'fullscreen' | 'offscreen' | 'stale'; requests?: PanelRequest[];
  memory?: LayoutMemory; now?: number } = {}) {
  return place({ body, screens: o.screens ?? [main], docked: o.docked, mouse: { x: 700, y: 400 }, requests: o.requests ?? [bubble],
    memory: o.memory, now: o.now ?? 0 });
}

test('the bubble on her roomier side with its top at her head', () => {
  const { placements: p } = layout(r(600, 100, 200, 400));
  assert.deepEqual(p.bubble, { frame: r(768, 300, 380, 200), side: 'right', docked: null, far: false });
});

test('a sharing panel and an annotation push the bubble to an open side, keeping a manual pin', () => {
  const body = r(600, 100, 200, 400), reserved = [r(768, 300, 380, 200), r(124, 250, 382, 220)];
  const input = { body, screens: [main], requests: [bubble], reserved };
  const f = place(input).placements.bubble!.frame;
  assert.equal(reserved.some(a => overlaps(f, a)), false);
  assert(inside(f, main.visibleFrame));
  const pinned = { ...bubble, pin: { x: 768, y: 500 } };
  assert.deepEqual(place({ ...input, requests: [pinned] }).placements.bubble!.frame, reserved[0]);
});

test('her left and right screen edges flip the bubble', () => {
  let { placements: p } = layout(r(40, 400, 200, 400), { requests: [bubble] });
  assert.deepEqual(p.bubble?.frame, r(208, 600, 380, 200));
  assert.equal(p.bubble?.side, 'right');
  ({ placements: p } = layout(r(1272, 100, 200, 400)));
  assert.deepEqual(p.bubble?.frame, r(924, 300, 380, 200));
  assert.equal(p.bubble?.side, 'left');
});

test('cards, not windows, hug her', () => {
  const body = r(1272, 100, 200, 400);
  const k = keepOutOf('bubble', body, r(body.x + body.w / 2, body.y + body.h, 0, 0), 1);
  const ci = fallbackInsets('bubble');
  const { placements: p } = layout(body, { requests: [{ ...bubble, cardInsets: ci }] });
  const c = cardIn(ci, p.bubble!.frame);
  assert.equal(p.bubble?.side, 'left');
  assert.equal(c.x + c.w, k.x - 8);
  assert.equal(c.y + c.h, body.y + body.h);
});

test('a head at the menu bar clamps the tops below it; the second screen is her head\'s', () => {
  let { placements: p } = layout(r(600, 557, 200, 400));
  assert.deepEqual(p.bubble?.frame, r(768, 749, 380, 200));
  ({ placements: p } = layout(r(2400, 200, 200, 400), { screens: [main, side], requests: [bubble, dock] }));
  for (const kind of ['bubble', 'dock'] as const) {
    assert.equal(inside(p[kind]!.frame, inset(side.visibleFrame, 8)), true);
    assert.equal(p[kind]!.docked, null);
  }
});

test('portrait without side room goes above; a tall body keeps it beside', () => {
  let { placements: p } = layout(r(390, 700, 300, 400), { screens: [portrait], requests: [{ ...bubble, size: { w: 480, h: 200 } }] });
  assert.equal(p.bubble?.side, 'above');
  assert.deepEqual(p.bubble?.frame, r(300, 1116, 480, 200));
  ({ placements: p } = layout(r(600, 20, 200, 900)));
  assert.deepEqual(p.bubble?.frame, r(768, 720, 380, 200));
});

test('docked: the dock\'s corner avoids her; hidden, fullscreen, offscreen or stale the bubble is the subtitle under the menu bar', () => {
  let { placements: p } = layout(r(1250, 500, 200, 400), { docked: 'stale', requests: [dock] });
  assert.deepEqual(p.dock?.frame, r(8, 761, 212, 188), 'clear of her');
  for (const reason of ['hidden', 'fullscreen', 'offscreen', 'stale'] as const) {
    const out = layout(r(600, 100, 200, 400), { docked: reason, requests: [bubble, dock] });
    p = out.placements;
    assert.deepEqual(p.bubble, { frame: r(566, 749, 380, 200), side: 'menubar', docked: reason, far: false });
    assert.deepEqual(p.dock, { frame: r(1292, 761, 212, 188), side: 'corner', docked: reason, far: false });
    assert.deepEqual(out.memory, {});
  }
});

/** A placed dock's column cards, left to right: the two ends of a split card, else its one card. */
function dockColumns(p: { frame: Rect; side: string }, request = dock): Rect[] {
  const i = request.cardInsets, card = cardIn(i, p.frame), w = request.size.w - i.left - i.right;
  return p.side === 'split' ? [{ ...card, w }, { ...card, x: card.x + card.w - w, w }] : [card];
}

test('the dock splits, a column GAP out each side of her torso and face; one side short of a column, all in one on the other; else above her', () => {
  const at = (body: Rect, screens = [main]) => place({ body, screens, requests: [dock] });
  const k = (body: Rect) => keepOutOf('dock', body, r(body.x + body.w / 2, body.y + body.h, 0, 0), 1);
  let body = r(600, 100, 200, 400);
  assert.deepEqual(k(body), r(644, 272, 112, 236), 'her torso 0.45–0.86 of 400 up and 48 a side, her face to her head top, grown by 8');
  let out = at(body);
  // One column's page each side, the frame spanning her keep-out between them.
  assert.deepEqual(out.placements.dock, { frame: r(440, 268, 520, 188), side: 'split', docked: null, far: false });
  const [left, right] = dockColumns(out.placements.dock!) as [Rect, Rect];
  assert.equal(left.x + left.w, k(body).x - 8);
  assert.equal(right.x, k(body).x + k(body).w + 8);
  assert.equal(left.y + left.h / 2, body.y + 0.655 * body.h);
  body = r(1272, 100, 200, 400);
  out = at(body);
  assert.equal(out.placements.dock?.side, 'left');
  assert.equal(cardIn(dock.cardInsets, out.placements.dock!.frame).x + 180, k(body).x - 8);
  body = r(100, 100, 200, 400);
  out = at(body);
  assert.deepEqual(out.placements.dock, { frame: r(248, 268, 212, 188), side: 'right', docked: null, far: false });
  const narrow: ScreenInfo = { id: 5, frame: r(0, 0, 400, 982), visibleFrame: r(0, 0, 400, 957) };
  out = at(r(100, 100, 200, 400), [narrow]);
  assert.deepEqual(out.placements.dock, { frame: r(94, 500, 212, 188), side: 'above', docked: null, far: false });
});

test('the dock keeps no side: one column by a screen edge splits again once she has room both sides', () => {
  let { placements: p, memory: mem } = place({ body: r(1272, 100, 200, 400), screens: [main], requests: [dock] });
  assert.equal(p.dock?.side, 'left');
  ({ memory: mem } = place({ body: r(1272, 100, 200, 400), screens: [main], requests: [], memory: mem }));
  ({ placements: p } = place({ body: r(600, 100, 200, 400), screens: [main], requests: [dock], memory: mem }));
  assert.equal(p.dock?.side, 'split');
  // 212 short of either side on a 700 wide screen: room for one column on her right only.
  const mid: ScreenInfo = { id: 6, frame: r(0, 0, 700, 982), visibleFrame: r(0, 0, 700, 957) };
  ({ placements: p } = place({ body: r(150, 100, 200, 400), screens: [mid], requests: [dock] }));
  assert.equal(p.dock?.side, 'right');
  ({ placements: p } = place({ body: r(250, 100, 200, 400), screens: [mid], requests: [dock] }));
  assert.equal(p.dock?.side, 'split');
});

/** A bust whose face runs from 0.7 to 0.95 of her box's height; its widths go by a full figure 0.25 / 0.16 boxes high. */
const BUST = { face: [0.7, 0.95] as [number, number] };
const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
const midY = (b: Rect) => b.y + b.h / 2;

test('in a bust her face is the reported share of her box and her torso runs from its bottom up to it', () => {
  const body = r(600, 100, 200, 400), head = r(700, 500, 0, 0), tall = 0.25 * 400 / 0.16;
  const { torso, face } = torsoAndFace(body, head, BUST);
  assert.deepEqual([face.y, face.h, torso.y, torso.h], [380, 100, 100, 280]);
  close(face.w, 2 * 0.06 * tall, 'face width');
  close(torso.w, 2 * 0.12 * tall, 'torso width');
  close(torso.x + torso.w / 2, 700, 'torso about her head top');
  // The dock keeps out of both, grown by 8; the bubble keeps to her face's width over her whole box.
  assert.deepEqual(keepOutOf('dock', body, head, 1, BUST), r(617, 92, 166, 396));
  assert.deepEqual(keepOutOf('bubble', body, head, 1, BUST), keepOutOf('bubble', body, head, 1));
});

test('in a bust whose face is wider than FACE_HALF_WIDTH the bubble and chip keep out of all of it', () => {
  const bust = { face: [0.5, 0.95] as [number, number] };
  const body = r(600, 100, 480, 750), head = r(840, 850, 0, 0);
  const { face } = torsoAndFace(body, head, bust);
  for (const kind of ['bubble', 'chip'] as const) {
    const k = keepOutOf(kind, body, head, 1, bust);
    assert.ok(k.x <= face.x && k.x + k.w >= face.x + face.w, `${kind}: ${JSON.stringify(k)} vs face ${JSON.stringify(face)}`);
  }
  const p = place({ body, head, screens: [main], mouse: { x: 840, y: 400 }, requests: [bubble], bust }).placements.bubble!;
  assert.equal(overlaps(cardIn(bubble.cardInsets, p.frame), face), false);
});

test('without a bust the layout is the full figure\'s', () => {
  const body = r(600, 100, 200, 400), head = r(700, 500, 0, 0);
  assert.deepEqual(torsoAndFace(body, head, null), torsoAndFace(body, head));
  assert.deepEqual(keepOutOf('dock', body, head, 1, null), r(644, 272, 112, 236));
  const input = { body, screens: [main], mouse: { x: 700, y: 400 }, requests: [bubble, dock] };
  assert.deepEqual(place({ ...input, bust: null }), place(input));
});

test('in a bust the dock\'s card covers neither her face nor her torso', () => {
  const body = r(600, 100, 200, 400), head = r(700, 500, 0, 0);
  const face = r(662.5, 380, 75, 100), torso = r(625, 100, 150, 280);
  for (const b of [body, r(1272, 100, 200, 400)]) {
    const dx = b.x - body.x, at = { ...head, x: head.x + dx };
    const p = place({ body: b, head: at, screens: [main], requests: [dock], bust: BUST }).placements.dock!;
    assert.equal(p.docked, null);
    for (const card of dockColumns(p)) {
      assert.equal(overlaps(card, { ...face, x: face.x + dx }), false, `${p.side}: face`);
      assert.equal(overlaps(card, { ...torso, x: torso.x + dx }), false, `${p.side}: torso`);
      close(card.y + card.h / 2, midY(torsoAndFace(b, at, BUST).torso), 'beside her torso\'s middle');
    }
  }
});

test('a bubble meeting the dock\'s column on its side moves up clear of it, on either side of a split dock; one on her other side stays', () => {
  const left: LayoutMemory = { bubble: { side: 'left', candidate: null, since: 0, hiddenAt: null } };
  for (const [memory, side, x] of [[undefined, 'right', 768], [left, 'left', 252]] as const) {
    const { placements: p } = layout(r(600, 100, 200, 400), { requests: [bubble, dock], memory });
    assert.deepEqual([p.bubble?.side, p.dock?.side], [side, 'split']);
    assert.deepEqual(p.bubble?.frame, r(x, 448, 380, 200));
    for (const column of dockColumns(p.dock!)) assert.equal(overlaps(p.bubble!.frame, column), false);
  }
  // By the screen's left edge the dock is one column on her right; a narrow bubble on her left stays at her head.
  const narrow = { ...bubble, size: { w: 120, h: 200 } };
  const { placements: p } = layout(r(150, 100, 200, 400), { requests: [narrow, dock], memory: left });
  assert.deepEqual([p.bubble?.side, p.dock?.side], ['left', 'right']);
  assert.deepEqual(p.bubble?.frame, r(62, 300, 120, 200));
});

test('a bubble whose lift clear of the dock lands on a reserved area goes where it covers neither', () => {
  const screen: ScreenInfo = { id: 1, frame: r(0, 0, 1400, 900), visibleFrame: r(0, 0, 1400, 900) };
  const small = { ...bubble, size: { w: 240, h: 150 } };
  const body = r(600, 100, 200, 400), reserved = [r(768, 520, 240, 60)];
  const lifted = place({ body, screens: [screen], requests: [small, dock], now: 0 }).placements.bubble!.frame;
  assert.equal(overlaps(lifted, reserved[0]!), true, 'the area is across the lifted frame');
  const { placements: p } = place({ body, screens: [screen], requests: [small, dock], reserved, now: 0 });
  assert.equal(p.dock?.side, 'split');
  assert.equal(overlaps(p.bubble!.frame, reserved[0]!), false);
  for (const column of dockColumns(p.dock!)) assert.equal(overlaps(p.bubble!.frame, column), false);
});

test('a dragged bubble whose frame a reserved area covers goes elsewhere, and back to where it was dragged once the area is gone', () => {
  const body = r(600, 100, 200, 400), dragged = { ...bubble, userOffset: { side: 'left' as const, gap: 30, along: 50 } };
  const at = place({ body, screens: [main], requests: [dragged], now: 0 }).placements.bubble!.frame;
  const reserved = [at];
  const memory = place({ body, screens: [main], requests: [dragged], now: 0 }).memory;
  const away = place({ body, screens: [main], requests: [dragged], reserved, memory, now: 0 });
  assert.equal(overlaps(away.placements.bubble!.frame, at), false);
  assert.deepEqual(place({ body, screens: [main], requests: [dragged], memory: away.memory, now: 0 }).placements.bubble!.frame, at);
});

test('rule 6: the column keeps its side while it fits, and switches only after half a second', () => {
  let { placements: p, memory: mem } = layout(r(600, 100, 200, 400), { requests: [bubble] });
  assert.equal(p.bubble?.side, 'right');
  for (const [i, x] of [880, 700, 850, 600].entries()) {
    ({ placements: p, memory: mem } = layout(r(x, 100, 200, 400), { requests: [bubble], memory: mem, now: (i + 1) * 2 }));
    assert.equal(p.bubble?.side, 'right');
  }
  const body = r(952, 100, 200, 400);
  mem = { bubble: { side: 'right', candidate: null, since: 0, hiddenAt: null } };
  for (const now of [0, 0.2, 0.49]) {
    ({ placements: p, memory: mem } = layout(body, { requests: [bubble], memory: mem, now }));
    assert.equal(p.bubble?.side, 'right');
    assert.equal(p.bubble?.frame.x, 1120);
  }
  assert.equal(mem.bubble?.candidate, 'left');
  ({ placements: p, memory: mem } = layout(body, { requests: [bubble], memory: mem, now: 0.5 }));
  assert.equal(p.bubble?.side, 'left');
});

test('the column side outlasts ten minutes hidden', () => {
  const body = r(600, 100, 200, 400);
  let { memory: mem } = layout(body, { requests: [], memory: { bubble: { side: 'left', candidate: null, since: 0, hiddenAt: null } }, now: 100 });
  assert.equal(mem.bubble?.hiddenAt, 100);
  const held = mem;
  let { placements: p } = layout(body, { requests: [bubble], memory: held, now: 699 });
  assert.equal(p.bubble?.side, 'left');
  ({ placements: p } = layout(body, { requests: [bubble], memory: held, now: 700 }));
  assert.equal(p.bubble?.side, 'right');
});

const chip: PanelRequest = { kind: 'chip', size: { w: 708, h: 246 }, cardInsets: fallbackInsets('chip'), visible: true };

test('the chip\'s status column on the bubble\'s side of her face, its card GAP under the bubble\'s hover row', () => {
  // Head top (700, 500), face 640…760.
  const body = r(600, 100, 200, 400);
  assert.deepEqual(fallbackInsets('chip'), { left: 330, right: 330, top: 0, bottom: 8 });
  const withBubble = { ...bubble, cardInsets: fallbackInsets('bubble') };
  let { placements: p, memory: mem } = layout(body, { requests: [withBubble, chip] });
  assert.equal(p.bubble?.side, 'right');
  assert.deepEqual(cardIn(withBubble.cardInsets, p.bubble!.frame), r(768, 338, 348, 162));
  assert.deepEqual(p.chip, { frame: r(438, 52, 708, 246), side: 'right', docked: null, far: false });
  assert.deepEqual(cardIn(chip.cardInsets, p.chip!.frame), r(768, 60, 48, 238));
  assert.equal(mem.bubble?.side, 'right');
  // Alone it takes the column's remembered side, and keeps the column from going stale.
  mem = { bubble: { side: 'left', candidate: null, since: 0, hiddenAt: null } };
  ({ placements: p, memory: mem } = layout(body, { requests: [chip], memory: mem, now: 100 }));
  assert.deepEqual(p.chip, { frame: r(254, 254, 708, 246), side: 'left', docked: null, far: false });
  assert.equal(mem.bubble?.hiddenAt, null);
  for (const reason of ['hidden', 'fullscreen', 'offscreen', 'stale'] as const) {
    ({ placements: p } = layout(body, { docked: reason, requests: [chip] }));
    assert.deepEqual(p.chip, { frame: r(402, 703, 708, 246), side: 'menubar', docked: reason, far: false });
  }
});

test('the chip takes the column beside her head while her hover buttons, closing, still show', () => {
  // At the screen's right edge the buttons go left; the chip, back when they close, stands where it stays once they hide.
  const body = r(1272, 100, 200, 400);
  const { placements: p } = layout(body, { requests: [dock, chip] });
  assert.equal(p.dock?.side, 'left');
  assert.deepEqual(p.chip, layout(body, { requests: [chip] }).placements.chip);
});

test('the chip stays on the bubble\'s side, not above her, when she stands 150 px from a screen edge', () => {
  const withBubble = { ...bubble, cardInsets: fallbackInsets('bubble') };
  for (const [x, side] of [[50, 'right'], [1262, 'left']] as const) {
    const { placements: p } = layout(r(x, 100, 200, 400), { requests: [withBubble, chip] });
    assert.equal(p.bubble?.side, side);
    assert.equal(p.chip?.side, side);
    const b = cardIn(withBubble.cardInsets, p.bubble!.frame), c = cardIn(chip.cardInsets, p.chip!.frame);
    assert.equal(c.y + c.h, b.y - ACTS_ROW - 8, 'its card GAP under the row of buttons the bubble shows under its card on hover');
    assert.equal(side === 'right' ? c.x : c.x + c.w, side === 'right' ? b.x : b.x + b.w, 'on the bubble\'s edge facing her');
  }
});

test('the chip goes above her head, kept on screen, only when neither side has its room', () => {
  // 382 a side beside her face: the bubble's 380, short of the chip's 386.
  const narrow: ScreenInfo = { id: 5, frame: r(0, 0, 900, 982), visibleFrame: r(0, 0, 900, 957) };
  const withBubble = { ...bubble, cardInsets: fallbackInsets('bubble') };
  const { placements: p } = layout(r(350, 100, 200, 400), { screens: [narrow], requests: [withBubble, chip] });
  assert.equal(p.bubble?.side, 'right');
  assert.deepEqual(p.chip, { frame: r(96, 508, 708, 246), side: 'above', docked: null, far: false });
  assert.equal(overlaps(cardIn(chip.cardInsets, p.chip!.frame), cardIn(withBubble.cardInsets, p.bubble!.frame)), false);
});

test('a chip kept on screen above her that would cover her face goes below her, else to a corner', () => {
  // 382 a side beside her face, short of the chip's 386; 28 over her head top (450, 696), short of its 246.
  const short: ScreenInfo = { id: 6, frame: r(0, 0, 900, 740), visibleFrame: r(0, 0, 900, 740) };
  for (const [body, side, docked] of [[r(350, 296, 200, 400), 'below', null], [r(350, 50, 200, 646), 'corner', 'noroom']] as const) {
    const { placements: p } = layout(body, { screens: [short], requests: [chip] });
    const card = cardIn(chip.cardInsets, p.chip!.frame);
    assert.equal(overlaps(card, keepOutOf('chip', body, r(450, 696, 0, 0), 1)), false, `card ${JSON.stringify(card)}`);
    assert.deepEqual([p.chip?.side, p.chip?.docked], [side, docked]);
  }
});

test('with no room for the chip opposite the bubble or above her, it stands under the bubble\'s card, both on screen', () => {
  const wide: ScreenInfo = { id: 4, frame: r(0, 0, 1440, 900), visibleFrame: r(0, 0, 1440, 900) };
  const text = { ...bubble, size: { w: 352, h: 280 }, cardInsets: fallbackInsets('bubble') };
  const { placements: p } = layout(r(280, 350, 200, 400), { screens: [wide], requests: [text, chip] });
  assert.equal(p.bubble?.side, 'right');
  const b = cardIn(text.cardInsets, p.bubble!.frame), c = cardIn(chip.cardInsets, p.chip!.frame);
  assert.equal(overlaps(b, c), false, `bubble ${JSON.stringify(b)} chip ${JSON.stringify(c)}`);
  const v = inset(wide.visibleFrame, 8);
  assert.ok(inside(p.bubble!.frame, v) && inside(p.chip!.frame, v));
});

test('the anchor payload: toHead from the panel centre, y down; room is the visible frame less the edge', () => {
  const { placements: p } = layout(r(600, 100, 200, 400));
  const a = anchorPayload('bubble', p.bubble!, 'settled', r(700, 500, 0, 0), [main]);
  assert.deepEqual(a, { panel: 'bubble', state: 'settled', side: 'right', docked: null, far: false, toHead: { dx: -258, dy: -100 },
    room: { width: 1496, height: 941 } });
});

class Panel implements FollowPanel {
  isShown = true;
  isFrozen = false;
  isKey = false;
  contentSize: { w: number; h: number } | null;
  cardInsets = null;
  moves: { frame: Rect; animated: boolean }[] = [];
  anchors: AnchorPayload[] = [];
  tookKey = 0;
  released = 0;
  constructor(size: { w: number; h: number }) { this.contentSize = size; }
  move(frame: Rect, animated: boolean) { this.moves.push({ frame, animated }); }
  pushAnchor(anchor: AnchorPayload) { this.anchors.push(anchor); }
  takeKey() { this.tookKey += 1; }
  releaseKey() { this.released += 1; }
}

function sample(body: Rect | null, now: number, o: { placement?: Rect | null; hidden?: boolean; head?: Rect } = {}) {
  return { body, bodyAt: body ? now : null, hidden: o.hidden ?? false, frontFullscreen: false, dragging: false, now, screens: [main],
    placement: o.placement ?? null, figure: 'si/default', visual: null, head: o.head ?? null };
}

test('the follower places a shown panel at once, holds inside the dead zone and docks when her samples go stale', () => {
  const b = new Panel({ w: 380, h: 200 }), d = new Panel({ w: 212, h: 188 });
  const f = new DesktopFollow({ bubble: b, dock: d });
  f.tick(sample(r(600, 100, 200, 400), 0), { x: 0, y: 0 });
  // The bubble's card lifted clear of the split dock's right column.
  assert.deepEqual(b.moves, [{ frame: r(752, 432, 380, 200), animated: false }]);
  assert.deepEqual(d.moves, [{ frame: r(440, 268, 520, 188), animated: false }]);
  assert.deepEqual(f.placedCard('dock'), { card: r(456, 284, 488, 156), side: 'split' });
  assert.equal(b.anchors.at(-1)?.state, 'settled');
  assert.equal(b.anchors.at(-1)?.side, 'right');
  // A small sway stays inside the dead zone.
  f.tick(sample(r(610, 100, 200, 400), 0.1), { x: 0, y: 0 });
  assert.equal(b.moves.length, 1);
  f.tick(sample(null, 10.1), { x: 0, y: 0 });
  assert.equal(f.state, 'docked');
  assert.equal(b.anchors.at(-1)?.docked, 'stale');
  assert.equal(b.anchors.at(-1)?.side, 'menubar');
});

test('a renderer stall under ten seconds keeps every panel where it is; one of ten docks them', () => {
  const b = new Panel({ w: 380, h: 200 }), d = new Panel({ w: 212, h: 188 });
  const f = new DesktopFollow({ bubble: b, dock: d });
  f.tick(sample(r(600, 100, 200, 400), 0), { x: 0, y: 0 });
  for (const now of [3.1, 5, 9.9]) {
    f.tick(sample(null, now), { x: 0, y: 0 });
    assert.notEqual(f.state, 'docked', `at ${now}`);
    assert.equal(b.anchors.at(-1)?.docked, null, `at ${now}`);
    assert.equal(b.moves.length, 1, `at ${now}`);
    assert.equal(d.moves.length, 1, `at ${now}`);
  }
  f.tick(sample(null, 11), { x: 0, y: 0 });
  assert.equal(f.state, 'docked');
  assert.equal(b.anchors.at(-1)?.docked, 'stale');
});

test('with her head capsule a seated wide column puts the bubble beside her head and the chip under it', () => {
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 0, 1920, 1055) };
  const b = new Panel({ w: 380, h: 200 }), c = new Panel({ w: 708, h: 246 });
  const f = new DesktopFollow({ bubble: b, chip: c });
  // The logged seated column, 1086 × 821, with her head a little under its top centre.
  const column = r(417, 34, 1086, 821), head = r(910, 700, 100, 100);
  f.tick({ ...sample(column, 0, { head }), screens: [display] }, { x: 0, y: 0 });
  const bubbleCard = f.placedCard('bubble')!, chipCard = f.placedCard('chip')!;
  assert.ok(bubbleCard.side === 'left' || bubbleCard.side === 'right', bubbleCard.side);
  assert.equal(bubbleCard.card.y + bubbleCard.card.h, 800, 'its card top at her head top');
  assert.equal(overlaps(bubbleCard.card, head), false);
  assert.equal(chipCard.side, bubbleCard.side);
  assert.ok(chipCard.card.y + chipCard.card.h <= bubbleCard.card.y, 'the chip under the bubble');
});

test('at 150 % the chip\'s card stands the hover row and GAP, in that display\'s pixels, under the bubble\'s', () => {
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 2880, 1620), visibleFrame: r(0, 0, 2880, 1584) };
  const b = new Panel({ w: 380, h: 200 }), c = new Panel({ w: 708, h: 246 });
  const f = new DesktopFollow({ bubble: b, chip: c }, () => {}, () => {}, () => {}, memoryOffsets(), () => 1.5);
  f.tick({ ...sample(r(1290, 150, 300, 600), 0), screens: [display] }, { x: 0, y: 0 });
  const bubbleCard = f.placedCard('bubble')!, chipCard = f.placedCard('chip')!;
  assert.ok(bubbleCard.side === 'left' || bubbleCard.side === 'right', bubbleCard.side);
  assert.equal(chipCard.side, bubbleCard.side);
  assert.equal(chipCard.card.y + chipCard.card.h, bubbleCard.card.y - (ACTS_ROW + 8) * 1.5);
});

test('at 150 % the chip above her stands the hover row and GAP, in that display\'s pixels, over a bubble above her', () => {
  const narrow: ScreenInfo = { id: 5, frame: r(0, 0, 900, 982), visibleFrame: r(0, 0, 900, 957) };
  // Too wide for the 382 beside her face, the bubble goes above her.
  const withBubble = { ...bubble, size: { w: 420, h: 120 }, cardInsets: fallbackInsets('bubble'), pixelsPerCss: 1.5 };
  const { placements: p } = layout(r(350, 100, 200, 400), { screens: [narrow], requests: [withBubble, { ...chip, size: { w: 708, h: 60 } }] });
  if (p.bubble?.side !== 'above' || p.chip?.side !== 'above') assert.fail(`bubble ${p.bubble?.side} chip ${p.chip?.side}`);
  const b = cardIn(withBubble.cardInsets, p.bubble.frame), c = cardIn(chip.cardInsets, p.chip.frame);
  assert.equal(c.y, b.y + b.h + (ACTS_ROW + 8) * 1.5);
});

test('while she walks the bubble eases after her head past a small dead zone and keeps its side', () => {
  const b = new Panel({ w: 380, h: 200 });
  const f = new DesktopFollow({ bubble: b });
  let t = 0, x = 600;
  const at = () => {
    f.tick(sample(r(x, 100, 200, 400), t, { head: r(x + 60, 440, 80, 80) }), { x: 0, y: 0 });
    t += 1 / 30;
  };
  at();
  const start = b.moves.at(-1)!.frame;
  // 40 px at 150 px/s, then three still ticks, short of her settling.
  for (let i = 0; i < 8; i++) {
    x += 5;
    at();
  }
  for (let i = 0; i < 3; i++) at();
  assert.equal(f.state, 'moving');
  const moved = b.moves.at(-1)!.frame.x - start.x;
  assert.ok(moved >= 20 && moved <= 40, `the bubble moved ${moved}`);
  assert.equal(f.placedCard('bubble')?.side, 'right');
  assert.ok(b.moves.slice(1).every((m) => !m.animated), 'eased by the ticks, not glided');
});

test('hidden, the bubble is the subtitle bar under the menu bar; a bubble page with nothing to show learns of the dock', () => {
  const b = new Panel({ w: 380, h: 120 });
  const f = new DesktopFollow({ bubble: b });
  f.tick(sample(r(600, 100, 200, 400), 0), { x: 0, y: 0 });
  f.tick(sample(null, 0.1, { hidden: true }), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(566, 829, 380, 120));
  assert.equal(b.anchors.at(-1)?.side, 'menubar');
  assert.equal(b.anchors.at(-1)?.docked, 'hidden');
  b.isShown = false;
  f.tick(sample(r(600, 100, 200, 400), 0.2), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, null);
  f.tick(sample(null, 0.3, { hidden: true }), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, 'hidden');
});

test('a frozen panel holds; her placement moves the panels once her box held', () => {
  const b = new Panel({ w: 380, h: 200 });
  const f = new DesktopFollow({ bubble: b });
  const at = placementBox(700, 100, 1);
  f.tick(sample(r(600, 100, 200, 400), 0, { placement: at }), { x: 0, y: 0 });
  assert.equal(b.moves.length, 1);
  b.isFrozen = true;
  const moved = placementBox(300, 100, 1);
  f.tick(sample(r(200, 100, 200, 400), 0.1, { placement: moved }), { x: 0, y: 0 });
  assert.equal(f.state, 'frozen');
  assert.equal(b.moves.length, 1);
  b.isFrozen = false;
  f.tick(sample(r(200, 100, 200, 400), 0.2, { placement: moved }), { x: 0, y: 0 });
  f.tick(sample(r(200, 100, 200, 400), 0.4, { placement: moved }), { x: 0, y: 0 });
  assert.equal(b.moves.length, 2);
  assert.equal(b.moves[1]!.animated, true);
  assert.equal(b.anchors.at(-1)?.state, 'glide');
});

test('while she walks in steps the bubble stays shown and goes along with her', () => {
  const b = new Panel({ w: 380, h: 200 }), d = new Panel({ w: 212, h: 188 });
  const f = new DesktopFollow({ bubble: b, dock: d });
  let t = 0;
  const at = (x: number, o: { placement?: Rect } = {}) => {
    f.tick(sample(r(x, 100, 200, 400), t, o), { x: 0, y: 0 });
    t += 0.1;
  };
  at(600, { placement: placementBox(700, 100, 1) });
  const before = b.moves.length;
  // Two walks of 300 px with a stop and her placement between them.
  for (let x = 630; x <= 900; x += 30) at(x);
  for (let i = 0; i < 4; i++) at(900, { placement: placementBox(1000, 100, 1) });
  const walked = b.moves.length;
  for (let x = 930; x <= 1200; x += 30) at(x);
  assert.ok(walked - before >= 2, `the bubble moved ${walked - before} times on the first walk`);
  assert.ok(b.moves.length - walked >= 2, `the bubble moved ${b.moves.length - walked} times on the second walk`);
});

test('while she walks in steps with only the split dock shown, it goes along with her before she stops', () => {
  const d = new Panel({ w: 212, h: 120 });
  const f = new DesktopFollow({ dock: d });
  let t = 0;
  const at = (x: number, o: { placement?: Rect } = {}) => {
    f.tick(sample(r(x, 100, 200, 400), t, o), { x: 0, y: 0 });
    t += 0.1;
  };
  at(600, { placement: placementBox(700, 100, 1) });
  assert.equal(f.placedCard('dock')?.side, 'split');
  const before = d.moves.length;
  for (let x = 630; x <= 900; x += 30) at(x);
  assert.ok(d.moves.length - before >= 1, `the dock moved ${d.moves.length - before} times on the walk`);
});

// Her body column from `placementBox`, `column` and the visual sample less its padding.
test('her body column: her visual rect less 24 a side around her anchor, or her capsules with each side at least 60', () => {
  const tracker = new AnchorTracker();
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 25, 1920, 1030) };
  const at = (input: Partial<AnchorInput>) => tracker.update({ body: null, bodyAt: null, hidden: false, frontFullscreen: false,
    dragging: false, now: 0, screens: [display], placement: null, figure: 'si/default', visual: null, ...input });
  assert.deepEqual(placementBox(1100, 33, 1), r(830, 33, 540, 780));
  // The visual rect 787…1459 × 9…782: lo = 787 - 1100 + 24 = -289, hi = 1459 - 1100 - 24 = 335, top = 782 - 33 - 24 = 725.
  const s = at({ body: r(860, 40, 470, 700), bodyAt: 0, placement: placementBox(1100, 33, 1), visual: r(787, 9, 672, 773) });
  assert.deepEqual(s.settledBody, r(811, 33, 624, 725));
  assert.deepEqual(s.head, r(1100, 758, 0, 0));
  assert.deepEqual(s.column, { anchor: { x: 1100, y: 33 }, source: 'visual', posture: 'standing' });
  // Capsules only, at scale 1.5: lo = -20 and hi = 26.7 widen to ±60, top = 900 / 1.5 = 600.
  const narrow = new AnchorTracker().update({ body: r(470, 100, 70, 900), bodyAt: 0, hidden: false, frontFullscreen: false, dragging: false,
    now: 0, screens: [display], placement: placementBox(500, 100, 1.5), figure: 'si/default', visual: null });
  assert.deepEqual(narrow.settledBody, r(410, 100, 180, 900));
  assert.deepEqual(narrow.head, r(500, 1000, 0, 0));
  assert.equal(narrow.column?.source, 'capsules');
});

test('on that column the dock splits beside her torso', () => {
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 0, 1920, 1055) };
  const d = new Panel({ w: 212, h: 188 });
  const lines: string[] = [];
  const f = new DesktopFollow({ dock: d }, (l) => lines.push(l));
  f.tick({ body: r(860, 40, 470, 700), bodyAt: 0, hidden: false, frontFullscreen: false, dragging: false, now: 0, screens: [display],
    placement: placementBox(1100, 33, 1), figure: 'si/default', visual: r(787, 9, 672, 773) }, { x: 0, y: 0 });
  assert.equal(f.placedCard('dock')?.side, 'split');
  assert.ok(lines.includes('desk: column anchor 1100,33 rect 811,33 624x725 source visual posture standing'));
  assert.ok(lines.includes('desk: dock frame 801,414 598x188'));
});

// The wheel: its panel centred where it opened, kept on the screen it opened on.
test('wheelFrame centres the panel on the point and moves it onto the visible frame of that point\'s screen', () => {
  assert.deepEqual(wheelFrame({ x: 700, y: 500 }, 520, [main, side]), r(440, 240, 520, 520));
  assert.deepEqual(wheelFrame({ x: 100, y: 900 }, 520, [main, side]), r(8, 429, 520, 520));
  assert.deepEqual(wheelFrame({ x: 3400, y: 20 }, 520, [main, side]), r(3432 - 8 - 520, 8, 520, 520));
});

// DesktopLayoutTests' command layer cases (rules 5, 6): the wheel and input in the cmd panel.
const cmd = (mode: 'ring' | 'input', w: number, h: number): PanelRequest =>
  ({ kind: 'cmd', size: { w, h }, cardInsets: ZERO_INSETS, visible: true, mode });
const input = cmd('input', 420, 60);

test('rule 5: without her, input sits a quarter up the mouse\'s screen and the ring in its middle', () => {
  const at = (request: PanelRequest) =>
    place({ body: null, screens: [main, side], mouse: { x: 2000, y: 500 }, requests: [request] }).placements.cmd;
  assert.deepEqual(at(cmd('input', 420, 60)), { frame: r(2262, 263.75, 420, 60), side: 'mouse', docked: 'hidden', far: false });
  assert.deepEqual(at(cmd('ring', 300, 300))?.frame, r(2322, 377.5, 300, 300));
});

test('input below her, then beside her', () => {
  let { placements: p } = layout(r(600, 300, 200, 400), { requests: [input] });
  assert.deepEqual(p.cmd, { frame: r(490, 224, 420, 60), side: 'below', docked: null, far: true });
  ({ placements: p } = layout(r(600, 30, 200, 400), { requests: [input] }));
  assert.deepEqual(p.cmd?.frame, r(816, 370, 420, 60));
  assert.equal(p.cmd?.side, 'right');
});

test('the command panel keeps clear of the bubble and the dock', () => {
  const { placements: p } = layout(r(600, 300, 200, 400), { requests: [bubble, dock, input] });
  assert.deepEqual([p.bubble?.side, p.dock?.side, p.cmd?.side], ['right', 'split', 'below']);
  assert.equal(overlaps(p.cmd!.frame, p.bubble!.frame), false);
  assert.equal(overlaps(p.cmd!.frame, p.dock!.frame), false);
});

test('rule 6: the command panel flips side only after 300 ms, and a side within the tolerance does not take over', () => {
  let { placements: p, memory: mem } = layout(r(600, 30, 200, 400), { requests: [input], now: 0 });
  assert.equal(p.cmd?.side, 'right', 'no room below her');
  const body = r(600, 150, 200, 400);
  ({ placements: p, memory: mem } = layout(body, { requests: [input], memory: mem, now: 0.1 }));
  assert.equal(p.cmd?.side, 'right');
  assert.equal(mem.cmd?.candidate, 'below');
  ({ placements: p, memory: mem } = layout(body, { requests: [input], memory: mem, now: 0.3 }));
  assert.equal(p.cmd?.side, 'right');
  ({ placements: p, memory: mem } = layout(body, { requests: [input], memory: mem, now: 0.4 }));
  assert.equal(p.cmd?.side, 'below');
  assert.deepEqual(mem.cmd, { side: 'below', candidate: null, since: 0, hiddenAt: null, mode: 'input' });

  // 16 pt under her keep-out is short of the frame and 40.
  const held: LayoutMemory = { cmd: { side: 'right', candidate: null, since: 0, hiddenAt: null, mode: 'input' } };
  ({ memory: mem } = layout(r(600, 100, 200, 400), { requests: [input], memory: held, now: 0 }));
  ({ placements: p } = layout(r(600, 100, 200, 400), { requests: [input], memory: mem, now: 5 }));
  assert.equal(p.cmd?.side, 'right');
});

// DesktopCoordinatorTests' command layer cases: open and close, the page closing it, 快速输入 in the bubble.
function commandFollower() {
  const panels = { bubble: new Panel({ w: 380, h: 120 }), cmd: new Panel({ w: 300, h: 300 }) };
  panels.bubble.isShown = false;
  panels.cmd.isShown = false;
  const commands: Record<string, unknown>[] = [];
  const f = new DesktopFollow(panels, () => {}, (c) => commands.push(c));
  return { f, ...panels, commands };
}

test('open takes key and close hands it back; the wheel closes on a click outside, input does not', () => {
  const { f, cmd: c, commands } = commandFollower();
  assert.equal(f.wantsTicks, false);
  f.open('ring', '你好');
  assert.deepEqual(commands, [{ kind: 'open', mode: 'ring', prefill: '你好' }]);
  assert.equal(c.tookKey, 1);
  assert.equal(f.wantsTicks, true);
  assert.equal(f.closesOnOutsideClick, true);
  c.isShown = true;
  f.tick(sample(r(600, 100, 160, 400), 0), { x: 10, y: 10 });
  const placed = c.moves.at(-1)!.frame;
  assert.equal(overlaps(cardIn(fallbackInsets('cmd'), placed), keepOut(r(600, 100, 160, 400))), false);
  f.close();
  assert.deepEqual(commands.at(-1), { kind: 'close' });
  assert.equal(c.released, 1);
  assert.equal(f.cmdMode, null);
  f.close();
  assert.equal(c.released, 1);
  f.open('input');
  assert.equal(f.closesOnOutsideClick, false);
});

test('the page hiding the command panel ends the mode', () => {
  const { f, cmd: c } = commandFollower();
  f.open('ring');
  c.isShown = true;
  f.tick(sample(r(600, 100, 160, 400), 0), { x: 10, y: 10 });
  assert.equal(f.cmdMode, 'ring');
  c.isShown = false;
  f.tick(sample(r(600, 100, 160, 400), 0.1), { x: 10, y: 10 });
  assert.equal(f.cmdMode, null);
});

test('快速输入 opens in the bubble and closes the command layer; a bare close goes first', () => {
  const { f, bubble: b, cmd: c, commands } = commandFollower();
  f.open('ring');
  commands.length = 0;
  f.openQuickInput('你好', { kind: 'scope', scopeId: 's1', files: 2 });
  assert.deepEqual(commands, [{ kind: 'close' }, { kind: 'scope', scopeId: 's1', files: 2 }, { kind: 'open', mode: 'input', prefill: '你好' }]);
  assert.equal(f.cmdMode, null);
  assert.equal(c.released, 1);
  assert.equal(b.tookKey, 1);
  assert.equal(c.tookKey, 1, 'only the ring\'s open keyed the cmd panel');
  assert.equal(f.quickInputOpen, true);
  f.closeQuickInput();
  assert.equal(f.quickInputOpen, false);
  assert.equal(b.released, 1);
  commands.length = 0;
  f.openQuickInput();
  assert.deepEqual(commands, [{ kind: 'close' }, { kind: 'open', mode: 'input' }]);
  assert.equal(c.released, 1);
});

test('a right click opens the wheel centred on the click, kept on screen, and tells the page where its centre is', () => {
  const { f, cmd: c, commands } = commandFollower();
  c.contentSize = { w: 520, h: 520 };
  f.open('ring', undefined, { centre: { x: 700, y: 500 }, screens: [main], at: true });
  assert.deepEqual(commands, [{ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } }]);
  c.isShown = true;
  f.tick(sample(r(600, 100, 160, 400), 0), { x: 700, y: 500 });
  assert.deepEqual(c.moves.at(-1)?.frame, r(440, 240, 520, 520));
  f.close();
  // Near her screen's corner the panel stays on screen and the centre moves within it.
  f.open('ring', undefined, { centre: { x: 100, y: 900 }, screens: [main], at: true });
  assert.deepEqual(commands.at(-1), { kind: 'open', mode: 'ring', at: { x: 92, y: 49 } });
  f.tick(sample(r(600, 100, 160, 400), 0.1), { x: 100, y: 900 });
  assert.deepEqual(c.moves.at(-1)?.frame, r(8, 429, 520, 520));
  f.close();
  // The hot key's wheel sends no centre: the page centres it in its box.
  f.open('ring', undefined, { centre: { x: 700, y: 500 }, screens: [main], at: false });
  assert.deepEqual(commands.at(-1), { kind: 'open', mode: 'ring' });
});

// DesktopLayoutTests' and DesktopCoordinatorTests' console cases: the console under the menu bar button, on its own channel.
const consoleRequest = (w: number, h: number, statusItem: Rect | null): PanelRequest =>
  ({ kind: 'console', size: { w, h }, cardInsets: ZERO_INSETS, visible: true, statusItem });

test('the console card hangs under the menu bar button even over her, its right edge kept on screen', () => {
  const item = r(1300, 957, 30, 25);
  let { placements: p } = layout(r(100, 100, 200, 400), { requests: [consoleRequest(360, 300, item)] });
  // The page is the card: its right edge on the button's, its top 4 pt below the menu bar.
  assert.deepEqual(p.console, { frame: r(970, 653, 360, 300), side: 'status', docked: null, far: true });
  ({ placements: p } = layout(r(1000, 500, 200, 400), { requests: [consoleRequest(360, 300, item)] }));
  assert.deepEqual(p.console, { frame: r(970, 653, 360, 300), side: 'status', docked: null, far: false });
  ({ placements: p } = layout(null, { requests: [consoleRequest(360, 300, r(1490, 957, 30, 25))] }));
  assert.equal(p.console!.frame.x + p.console!.frame.w, 1504, 'the card\'s right edge stays on screen');
  ({ placements: p } = layout(null, { docked: 'stale', requests: [dock, consoleRequest(360, 300, item)] }));
  assert.equal(overlaps(p.dock!.frame, p.console!.frame), false, 'a cornered dock keeps clear of the console');
});

test('the console card stands on a taskbar at the bottom, its right edge on the notification area icon\'s', () => {
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 48, 1920, 1032) };
  const { placements: p } = layout(null, { screens: [display], requests: [consoleRequest(360, 300, r(1700, 12, 24, 24))] });
  // 12 pt above the taskbar.
  assert.deepEqual(p.console!.frame, r(1364, 60, 360, 300));
});

const ITEM = r(1188, 873, 36, 24);

function consoleFollower() {
  const panels = { console: new Panel({ w: 392, h: 261 }), cmd: new Panel({ w: 300, h: 300 }), bubble: new Panel({ w: 380, h: 120 }) };
  for (const p of Object.values(panels)) p.isShown = false;
  const commands: Record<string, unknown>[] = [], consoleCommands: Record<string, unknown>[] = [];
  const f = new DesktopFollow(panels, () => {}, (c) => commands.push(c), (c) => consoleCommands.push(c));
  const at = (now: number) => f.tick(sample(r(600, 100, 160, 400), now), { x: 10, y: 10 });
  return { f, ...panels, commands, consoleCommands, at };
}

test('the console waits for its own size, then aligns its card with the menu bar button', () => {
  const { f, console: c, commands, consoleCommands, at } = consoleFollower();
  c.contentSize = null;
  f.openConsole(ITEM);
  assert.deepEqual(consoleCommands, [{ kind: 'openConsole' }]);
  assert.deepEqual(commands, [], 'the other pages get nothing');
  assert.equal(c.tookKey, 1);
  assert.equal(f.wantsTicks, true);
  c.isShown = true;
  c.isKey = true;
  at(0);
  assert.equal(c.moves.length, 0, 'not placed with the empty page\'s size');
  c.contentSize = { w: 392, h: 261 };
  at(0.1);
  // Its right edge on the button's, its top 4 pt below the menu bar.
  assert.deepEqual(c.moves, [{ frame: r(1224 - 392, 873 - 4 - 261, 392, 261), animated: false }]);
});

test('the console shows with an unchanged size after a while', () => {
  const { f, console: c, at } = consoleFollower();
  c.isShown = true;
  f.openConsole(ITEM);
  at(0);
  at(0.2);
  assert.equal(c.moves.length, 0);
  at(0.4);
  assert.deepEqual(c.moves.at(-1)?.frame, r(832, 608, 392, 261));
});

test('the wheel opens in the command panel and leaves the console; closing either leaves the other; the page closing it ends it', () => {
  const { f, console: c, cmd, commands, consoleCommands, at } = consoleFollower();
  c.isShown = true;
  f.openConsole(ITEM);
  at(0);
  at(0.4);
  const frame = c.moves.at(-1)!.frame;
  f.open('ring');
  cmd.isShown = true;
  at(0.5);
  at(0.9);
  assert.equal(f.consoleOpen, true);
  assert.deepEqual(c.moves.at(-1)?.frame, frame);
  assert.equal(c.moves.length, 1);
  assert.notDeepEqual(cmd.moves.at(-1)?.frame, frame);
  f.close();
  assert.equal(f.consoleOpen, true);
  assert.equal(f.closesOnOutsideClick, true, 'the console closes on a click outside it');
  assert.deepEqual(consoleCommands, [{ kind: 'openConsole' }], 'no wheel command reaches the console');
  assert.deepEqual(commands, [{ kind: 'open', mode: 'ring' }, { kind: 'close' }]);
  f.open('ring');
  commands.length = 0;
  f.closeConsole();
  assert.equal(f.consoleOpen, false);
  assert.equal(f.cmdMode, 'ring');
  assert.deepEqual(commands, []);
  assert.equal(c.released, 1);
  f.closeConsole();
  assert.equal(c.released, 1);
  f.openConsole(ITEM);
  at(1);
  c.isShown = false;
  at(1.1);
  assert.equal(f.consoleOpen, false, 'the page hid it');
});

test('快速输入 closes an open console', () => {
  const { f, consoleCommands } = consoleFollower();
  f.openConsole(r(1400, 1040, 30, 24));
  consoleCommands.length = 0;
  f.openQuickInput();
  assert.equal(f.consoleOpen, false);
  assert.deepEqual(consoleCommands, [{ kind: 'close' }]);
});

test('placementToCss and anchorPayload scale toHead and room into CSS px on HiDPI screens', () => {
  assert.deepEqual(placementToCss(r(200, 100, 400, 800), 2), r(100, 50, 200, 400));
  const { placements: p } = layout(r(600, 100, 200, 400));
  const a = anchorPayload('bubble', p.bubble!, 'settled', r(700, 500, 0, 0), [main], () => 2);
  assert.deepEqual(a.toHead, { dx: -129, dy: -50 });
  // The layout's 8 pt edge is 16 placement units here.
  assert.deepEqual(a.room, { width: 740, height: 463 });
});
