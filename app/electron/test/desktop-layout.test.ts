// The bubble, dock and wheel placement (src/common/desktop-layout.ts) with the cases and values of DesktopLayoutTests, and the
// follower (src/common/desktop-follow.ts) with those of DesktopCoordinatorTests and AvatarAnchorTrackerTests that cover them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopFollow, type FollowPanel, type OffsetStore } from '../src/common/desktop-follow.ts';
import { anchorPayload, cardIn, fallbackInsets, inside, inset, keepOut, keepOutOf, type LayoutMemory, overlaps,
  type PanelKind, type PanelRequest, place, placementToCss, torsoAndFace, type UserOffset, ZERO_INSETS, type AnchorPayload } from '../src/common/desktop-layout.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';

/** A 1512 × 982 main display with a 25 pt menu bar, a 1920 × 1080 display to its right, and a portrait display. */
const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const bubble: PanelRequest = { kind: 'bubble', size: { w: 380, h: 200 }, cardInsets: ZERO_INSETS };
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

/** An offset store that keeps nothing across launches. */
function memoryStore(): OffsetStore {
  const saved = new Map<PanelKind, UserOffset>();
  return { get: (k) => saved.get(k) ?? null, set: (k, o) => { saved.set(k, o); }, clear: (k) => { saved.delete(k); } };
}

function layout(body: Rect | null, o: { screens?: ScreenInfo[]; docked?: 'hidden' | 'fullscreen' | 'offscreen' | 'stale'; requests?: PanelRequest[];
  memory?: LayoutMemory; now?: number } = {}) {
  return place({ body, screens: o.screens ?? [main], docked: o.docked, mouse: { x: 700, y: 400 }, requests: o.requests ?? [bubble],
    memory: o.memory, now: o.now ?? 0 });
}

test('her left and right screen edges flip the bubble', () => {
  let { placements: p } = layout(r(40, 400, 200, 400), { requests: [bubble] });
  assert.deepEqual(p.bubble?.frame, r(208, 600, 380, 200));
  assert.equal(p.bubble?.side, 'right');
  ({ placements: p } = layout(r(1272, 100, 200, 400)));
  assert.deepEqual(p.bubble?.frame, r(924, 300, 380, 200));
  assert.equal(p.bubble?.side, 'left');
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

test('a dragged bubble whose frame a reserved area covers goes elsewhere, and back to where it was dragged once the area is gone', () => {
  const body = r(600, 100, 200, 400), dragged = { ...bubble, userOffset: { side: 'left' as const, gap: 30, along: 50 } };
  const at = place({ body, screens: [main], requests: [dragged], now: 0 }).placements.bubble!.frame;
  const reserved = [at];
  const memory = place({ body, screens: [main], requests: [dragged], now: 0 }).memory;
  const away = place({ body, screens: [main], requests: [dragged], reserved, memory, now: 0 });
  assert.equal(overlaps(away.placements.bubble!.frame, at), false);
  assert.deepEqual(place({ body, screens: [main], requests: [dragged], memory: away.memory, now: 0 }).placements.bubble!.frame, at);
});

const chip: PanelRequest = { kind: 'chip', size: { w: 708, h: 246 }, cardInsets: fallbackInsets('chip') };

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

test('a renderer stall under ten seconds keeps every panel where it is; one of ten docks them', () => {
  const b = new Panel({ w: 380, h: 200 }), d = new Panel({ w: 212, h: 188 });
  const f = new DesktopFollow({ bubble: b, dock: d }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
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

test('hidden, the bubble is the subtitle bar under the menu bar; a bubble page with nothing to show learns of the dock', () => {
  const b = new Panel({ w: 380, h: 120 });
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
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

test('Settled at 30 Hz with nothing changed, no tick lays the panels out or serializes an anchor; her move, a new size or a display change is laid out on the next tick', () => {
  const b = new Panel({ w: 380, h: 200 }), c = new Panel({ w: 708, h: 246 });
  // `place` converts once per run and `anchorPayload` once per panel; the rest of a tick converts the same each time.
  let conversions = 0;
  const f = new DesktopFollow({ bubble: b, chip: c }, () => {}, () => {}, () => {}, memoryStore(), () => { conversions += 1; return 1; });
  let now = 0, body = r(600, 100, 200, 400), screens = [main];
  const tick = () => { now += 1 / 30; f.tick({ ...sample(body, now), screens }, { x: 0, y: 0 }); };
  for (let i = 0; i < 30; i += 1) tick();
  assert.equal(f.state, 'settled');
  const stringify = JSON.stringify;
  let serial = 0;
  JSON.stringify = ((...a: Parameters<typeof stringify>) => { serial += 1; return stringify(...a); }) as typeof stringify;
  conversions = 0;
  const moves = b.moves.length + c.moves.length, anchors = b.anchors.length + c.anchors.length;
  try { for (let i = 0; i < 60; i += 1) tick(); } finally { JSON.stringify = stringify; }
  const quiet = conversions / 60;
  console.log(`IDLE follow per second: pixelsPerDip ${conversions / 2}, JSON.stringify ${serial / 2}`);
  assert.equal(serial, 0, 'no anchor serialized');
  assert.equal(b.moves.length + c.moves.length, moves);
  assert.equal(b.anchors.length + c.anchors.length, anchors);

  // `place` once and both anchors on the tick after each change.
  body = r(900, 100, 200, 400);
  conversions = 0;
  const was = b.moves.at(-1)!.frame.x;
  tick();
  assert.equal(conversions, quiet + 3, 'her move beyond the dead zone');
  assert.equal(b.moves.at(-1)?.frame.x, was + 300, 'the bubble goes with her on that tick');
  for (let i = 0; i < 30; i += 1) tick();
  b.contentSize = { w: 380, h: 260 };
  conversions = 0;
  tick();
  assert.ok(conversions >= quiet + 1, 'a new content size');
  assert.equal(b.moves.at(-1)?.frame.h, 260);
  for (let i = 0; i < 30; i += 1) tick();
  screens = [{ ...main, visibleFrame: { x: 0, y: 0, w: 1300, h: 957 } }];
  conversions = 0;
  tick();
  assert.ok(conversions >= quiet + 1, 'a display whose visible frame shrank');
  assert.ok(b.moves.at(-1)!.frame.x + 380 <= 1300 - 8, 'the bubble keeps inside it');
});

test('Idle at 30 Hz with the bubble waiting to change sides: with nothing else changing it changes once SIDE_DELAY has passed', () => {
  const b = new Panel({ w: 380, h: 200 });
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0, body = r(600, 100, 200, 400);
  const tick = () => { now += 1 / 30; f.tick(sample(body, now), { x: 0, y: 0 }); };
  for (let i = 0; i < 30; i += 1) tick();
  assert.equal(b.anchors.at(-1)?.side, 'right');
  // Too little room on her right to keep the bubble there with GAP to spare, enough to hold it while the left waits.
  body = r(969, 100, 200, 400);
  const sides: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    tick();
    sides.push(b.anchors.at(-1)!.side);
  }
  assert.deepEqual(sides.slice(0, 14), Array(14).fill('right'), 'held for SIDE_DELAY');
  assert.equal(sides.at(-1), 'left', 'then on the left');
  assert.ok(b.moves.at(-1)!.frame.x < 969, 'and moved there');
});

test('Idle at 30 Hz, her head moving with her placement and the layout unchanged sends the anchor again', () => {
  const b = new Panel({ w: 380, h: 200 });
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0, placement = r(560, 100, 280, 500);
  const body = r(600, 100, 200, 400);
  const tick = () => { now += 1 / 30; f.tick(sample(body, now, { placement }), { x: 0, y: 0 }); };
  for (let i = 0; i < 30; i += 1) tick();
  const moves = b.moves.length, toHead = b.anchors.at(-1)!.toHead!;
  placement = r(530, 100, 280, 500);
  for (let i = 0; i < 30; i += 1) tick();
  assert.equal(b.moves.length, moves, 'within the dead zone the bubble stays');
  assert.deepEqual(b.anchors.at(-1)?.toHead, { dx: toHead.dx - 30, dy: toHead.dy }, 'its tail points 30 pt further left');
});

test('her column line is written once while she sways in place, and again once she moves past the dead zone', () => {
  const lines: string[] = [];
  const f = new DesktopFollow({ bubble: new Panel({ w: 380, h: 200 }) }, (line) => lines.push(line), () => {}, () => {}, memoryStore(), () => 1);
  let now = 0, x = 560;
  const tick = (sway: number) => {
    now += 1 / 30;
    f.tick(sample(r(x + 40 + sway, 100, 200, 400 + sway), now, { placement: r(x + sway, 100, 280, 500) }), { x: 0, y: 0 });
  };
  for (let second = 0; second < 30; second += 1) {
    for (let i = 0; i < 30; i += 1) tick(second % 2 === 0 ? 0 : 3);
  }
  const column = () => lines.filter((l) => l.startsWith('desk: column anchor'));
  assert.equal(column().length, 1, column().join('\n'));
  x = 900;
  for (let i = 0; i < 30; i += 1) tick(0);
  assert.equal(column().length, 2, column().join('\n'));
  assert.match(column()[1]!, /^desk: column anchor 1040,100 /);
});

// DesktopLayoutTests' command layer cases (rules 5, 6): the wheel and input in the cmd panel.

// DesktopCoordinatorTests' command layer cases: open and close, the page closing it, 快速输入 in the bubble.
function commandFollower() {
  const panels = { bubble: new Panel({ w: 380, h: 120 }), cmd: new Panel({ w: 300, h: 300 }) };
  panels.bubble.isShown = false;
  panels.cmd.isShown = false;
  const commands: Record<string, unknown>[] = [];
  const f = new DesktopFollow(panels, () => {}, (c) => commands.push(c), () => {}, memoryStore(), () => 1);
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
  ({ kind: 'console', size: { w, h }, cardInsets: ZERO_INSETS, statusItem });

test('the console card stands on a taskbar at the bottom, its right edge on the notification area icon\'s', () => {
  const display: ScreenInfo = { id: 4, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 48, 1920, 1032) };
  const { placements: p } = layout(null, { screens: [display], requests: [consoleRequest(360, 300, r(1700, 12, 24, 24))] });
  // 12 pt above the taskbar.
  assert.deepEqual(p.console!.frame, r(1364, 60, 360, 300));
});

test('placementToCss and anchorPayload scale toHead and room into CSS px on HiDPI screens', () => {
  assert.deepEqual(placementToCss(r(200, 100, 400, 800), 2), r(100, 50, 200, 400));
  const { placements: p } = layout(r(600, 100, 200, 400));
  const a = anchorPayload('bubble', p.bubble!, 'settled', r(700, 500, 0, 0), [main], () => 2);
  assert.deepEqual(a.toHead, { dx: -129, dy: -50 });
  // The layout's 8 pt edge is 16 placement units here.
  assert.deepEqual(a.room, { width: 740, height: 463 });
});
