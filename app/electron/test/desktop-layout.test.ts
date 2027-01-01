// Where the desktop panels stand (src/common/desktop-layout.ts) and how they follow her (src/common/desktop-follow.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopFollow, type FollowPanel, type MoveBy, type OffsetStore } from '../src/common/desktop-follow.ts';
import { type AnchorPayload, anchorPayload, cardIn, type CardInsets, fallbackInsets, inside, inset, insetsOf, overlaps,
  type PanelKind, type PanelRequest, place, placementToCss, type SideMemory, type UserOffset } from '../src/common/desktop-layout.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';

/** A 1512 × 982 main display with a 25 pt menu bar. */
const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const request = (kind: PanelKind, w: number, h: number, cardInsets = fallbackInsets(kind)): PanelRequest =>
  ({ kind, size: { w, h }, cardInsets, userOffset: null, pin: null, pixelsPerCss: 1, clicks: [], stays: null, side: null });
const bubble = request('bubble', 380, 200, { left: 0, right: 0, top: 0, bottom: 0 });
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

/** An offset store that keeps nothing across launches. */
function memoryStore(): OffsetStore {
  const saved = new Map<PanelKind, UserOffset>();
  return { get: (k) => saved.get(k) ?? null, set: (k, o) => { saved.set(k, o); }, clear: (k) => { saved.delete(k); } };
}

function layout(body: Rect, requests: PanelRequest[], screen = main, hx = body.x + body.w / 2) {
  return laid(body, requests, null, screen, hx).placements;
}

function laid(body: Rect, requests: PanelRequest[], memory: SideMemory | null, screen = main, hx = body.x + body.w / 2) {
  return place({ body, head: r(hx, body.y + body.h, 0, 0), screen: null, lastScreen: null, screens: [screen], docked: null, mouse: { x: 700, y: 400 },
    requests, memory, now: 0, reserved: [], scale: 1, bust: null, face: null, holdSides: false, pixelsPerDip: () => 1 });
}

test('her left and right screen edges flip the bubble', () => {
  const at = (body: Rect) => layout(body, [bubble]).bubble;
  assert.deepEqual([at(r(40, 400, 200, 400))?.frame, at(r(40, 400, 200, 400))?.side], [r(208, 600, 380, 200), 'right']);
  assert.deepEqual([at(r(1272, 100, 200, 400))?.frame, at(r(1272, 100, 200, 400))?.side], [r(924, 300, 380, 200), 'left']);
});

test('walking to one edge and back to the other, she has the bubble change side once each way, and it leaves a side without room for the status', () => {
  const walk = (requests: PanelRequest[]) => {
    let memory: SideMemory | null = null;
    const turns: [string, number][] = [];
    const steps = Array.from({ length: 1313 }, (_, x) => x);
    for (const x of [...steps, ...steps.toReversed()]) {
      const next = laid(r(x, 100, 200, 400), requests, memory), side = next.placements.bubble!.side;
      if (turns.at(-1)?.[0] !== side) turns.push([side, x]);
      memory = next.memory;
    }
    return turns;
  };
  const alone = walk([bubble]), withStatus = walk([{ ...bubble, size: { w: 200, h: 200 } }, request('chip', 708, 246)]);
  assert.deepEqual([alone, withStatus].map((turns) => turns.map(([side]) => side)), [['right', 'left', 'right'], ['right', 'left', 'right']]);
  // The bubble alone, 200 wide, still fits there.
  assert.ok(withStatus[1]![1] < 1512 - 8 - 8 - 200 - 168, `left the right side at ${withStatus[1]![1]}`);
});

test('with no room for the chip opposite the bubble or above her, it stands under the bubble\'s card, both on screen', () => {
  const wide: ScreenInfo = { id: 4, frame: r(0, 0, 1440, 900), visibleFrame: r(0, 0, 1440, 900) };
  const text = request('bubble', 352, 280), chip = request('chip', 708, 246);
  const p = layout(r(280, 350, 200, 400), [text, chip], wide);
  assert.equal(p.bubble?.side, 'right');
  assert.equal(overlaps(cardIn(text.cardInsets, p.bubble!.frame), cardIn(chip.cardInsets, p.chip!.frame)), false);
  const v = inset(wide.visibleFrame, 8);
  assert.ok(inside(p.bubble!.frame, v) && inside(p.chip!.frame, v));
});

test('under a card at her head the status marks stand beside her whole body, on both sides and on the smallest screen', () => {
  const card = request('bubble', 352, 176), marks = request('chip', 708, 256, { left: 337, right: 337, top: 4, bottom: 256 - 4 - 76 });
  for (const w of [1024, 1512]) {
    const screen: ScreenInfo = { id: 5, frame: r(0, 0, w, 640), visibleFrame: r(0, 0, w, 615) };
    const body = r(w / 2 - 90, 40, 180, 460), face = r(w / 2 - 30, 440, 60, 60);
    // As she walks her face goes first: her body is where it was.
    for (const [side, step] of [['left', 0], ['right', 0], ['left', -20], ['right', 20]] as const) {
      const p = place({ body, head: r(w / 2, 500, 0, 0), screen: null, lastScreen: null, screens: [screen], docked: null, mouse: { x: 0, y: 0 },
        requests: [card, marks], memory: { side, hiddenAt: null }, now: 0, reserved: [], scale: 1, bust: null, face: { ...face, x: face.x + step },
        holdSides: false, pixelsPerDip: () => 1 }).placements;
      const chip = cardIn(marks.cardInsets, p.chip!.frame), where = `${w} ${side} ${step}: ${JSON.stringify(p)}`;
      assert.deepEqual([p.bubble!.side, p.chip!.side, p.chip!.docked], [side, side, null], where);
      assert.ok(!overlaps(chip, { ...body, x: body.x + step }) && !overlaps(chip, cardIn(card.cardInsets, p.bubble!.frame)) && inside(chip, screen.visibleFrame), where);
    }
  }
});

test('as she sits on a window with the talk window beside her, the status marks stay by her head', () => {
  const marks = request('chip', 682, 256, { left: 324, right: 324, top: 4, bottom: 256 - 4 - 76 });
  // Over the middle of the screen, near its top, and by either edge, where only the room above her is left.
  for (const [x, y] of [[960, 330], [960, 560], [200, 330], [1720, 330]] as const) {
    const body = { ...seated(x), y }, face = r(x - 40, y + body.h - 80, 80, 80);
    const at = (requests: PanelRequest[]) => place({ body, head: r(x, y + body.h, 0, 0), screen: null, lastScreen: null, screens: [wide], docked: null,
      mouse: { x: 0, y: 0 }, requests, memory: null, now: 0, reserved: [], scale: 1, bust: null, face, holdSides: false, pixelsPerDip: () => 1 }).placements;
    const p = at([talkOnly, marks]), chip = cardIn(marks.cardInsets, p.chip!.frame), where = `${x},${y}: ${JSON.stringify(p)}`;
    const apart = Math.hypot(Math.max(0, chip.x - face.x - face.w, face.x - chip.x - chip.w), Math.max(0, chip.y - face.y - face.h, face.y - chip.y - chip.h));
    assert.ok(p.chip!.docked === null && apart < 100, `${Math.round(apart)} from her face at ${where}`);
    assert.ok(inside(chip, wide.visibleFrame) && !overlaps(chip, face) && !overlaps(chip, cardIn(talkOnly.cardInsets, p.bubble!.frame)), where);
    assert.deepEqual(p.bubble, at([talkOnly]).bubble, where);
  }
});

test('while her hover buttons are open the status marks stay, on screen, off the buttons, the bubble and her face', () => {
  const dock = request('dock', 212, 188), marks = request('chip', 708, 256, { left: 337, right: 337, top: 4, bottom: 256 - 4 - 118 });
  for (const h of [300, 460, 640]) {
    for (const x of [30, 660, 1300]) {
      for (const panels of [[dock, marks], [{ ...bubble, size: { w: 200, h: 90 } }, dock, marks]]) {
        const body = r(x, 60, 0.4 * h, h), p = layout(body, panels), chip = cardIn(marks.cardInsets, p.chip!.frame), w = 180;
        const card = cardIn(dock.cardInsets, p.dock!.frame);
        const rows = p.dock!.side === 'split' ? [{ ...card, w }, { ...card, x: card.x + card.w - w, w }] : [card];
        const where = `h ${h} x ${x} panels ${panels.length}: ${JSON.stringify(p)}`;
        assert.ok(p.chip!.docked === null && inside(chip, main.visibleFrame), where);
        const face = r(body.x + body.w / 2 - 0.06 * h, 60 + 0.84 * h, 0.12 * h, 0.16 * h);
        assert.ok([...rows, face, ...(p.bubble ? [p.bubble.frame] : [])].every((c) => !overlaps(chip, c)), where);
      }
    }
  }
});

test('the status marks give way to the talk window and her hover buttons, also while the user types and from where the user put them', () => {
  const inFrame = insetsOf(r(324, 4, 34, 118), { w: 682, h: 256 });
  for (const put of [null, { side: 'above', gap: -277, along: -426 }] as const) {
    for (const [typing, dock] of [[false, false], [true, false], [false, true]] as const) {
      for (let x = 0; x <= 1332; x += 111) {
        const chip = new Panel({ w: 682, h: 256 }), talk = new Panel(talkSize), rows = new Panel(dockSize), offsets = memoryStore();
        chip.cardInsets = inFrame;
        talk.cardInsets = talkClicks[0]!;
        talk.isShown = rows.isShown = false;
        if (put) offsets.set('chip', put);
        const f = new DesktopFollow({ chip, bubble: talk, dock: rows }, () => {}, () => {}, () => {}, offsets, () => 1);
        let now = 0;
        const run = () => { for (const end = now + 1; now < end; now += 1 / 30) f.tick(sample(r(x, 0, 180, 460), now), { x: 0, y: 0 }); };
        run();
        talk.isShown = true;
        talk.isKey = typing;
        rows.isShown = dock;
        run();
        const marks = f.placedCard('chip')!.card, card = f.placedCard('dock')?.card, w = dockSize.w - 32;
        const columns = card ? [{ ...card, w }, { ...card, x: card.x + card.w - w, w }] : [];
        const where = `x ${x} put ${!!put} typing ${typing}: ${JSON.stringify(marks)}`;
        assert.equal(chip.anchors.at(-1)!.docked, null, where);
        assert.ok(inside(marks, main.visibleFrame) && ![f.placedCard('bubble')!.card, ...columns].some((c) => overlaps(marks, c)), where);
      }
    }
  }
});

test('the talk window stays by her while a full list of downloads stands in the corner beside her', () => {
  const reserved = [r(1184, 16, 312, 388)], talk = { ...talkOnly, cardInsets: talkClicks[0]! };
  for (const [w, h] of [[180, 460], [300, 300], [180, 700]] as const) {
    for (let x = 0; x <= 1512 - w; x += 12) {
      const face = r(x + w / 2 - 30, h - 60, 60, 60);
      const p = place({ body: r(x, 0, w, h), head: r(x + w / 2, h, 0, 0), screen: null, lastScreen: null, screens: [main], docked: null, mouse: { x: 0, y: 0 },
        requests: [talk], memory: null, now: 0, reserved, scale: 1, bust: null, face, holdSides: false, pixelsPerDip: () => 1 }).placements.bubble!;
      const card = cardIn(talk.cardInsets, p.frame);
      const apart = Math.hypot(Math.max(0, card.x - face.x - face.w, face.x - card.x - card.w), Math.max(0, card.y - face.y - face.h, face.y - card.y - card.h));
      assert.ok(p.docked === null && apart < 250 && inside(p.frame, main.visibleFrame), `${w}x${h} at ${x}: ${Math.round(apart)} from her face`);
    }
  }
});

test('the dock never covers her torso or face and stays on screen', () => {
  const dock = request('dock', 212, 188), w = 180;
  for (const h of [300, 520, 760]) {
    for (let hx = 0; hx <= 1512; hx += 37) {
      for (const lean of [-0.3, 0, 0.3]) {
        const bw = 1.1 * h, body = r(hx - bw / 2 + lean * bw, 60, bw, h);
        const { frame, side } = layout(body, [dock], main, hx).dock!, card = cardIn(dock.cardInsets, frame);
        const cards = side === 'split' ? [{ ...card, w }, { ...card, x: card.x + card.w - w, w }] : [card];
        // Shares of her height: the torso 0.45–0.86 and 0.12 either side of her head, the face 0.84–1 and 0.06.
        const core = [r(hx - 0.12 * h, 60 + 0.45 * h, 0.24 * h, 0.41 * h), r(hx - 0.06 * h, 60 + 0.84 * h, 0.12 * h, 0.16 * h)];
        assert.ok(cards.every((c) => inside(c, inset(main.visibleFrame, 8)) && !core.some((k) => overlaps(c, k))), `h ${h} head ${hx} lean ${lean}: ${side}`);
      }
    }
  }
});

/** 1920 × 1080 with a 31 pt menu bar, the bubble's page with the talk window alone and with the card of a dropped file under it, and her
 *  hover buttons: the sizes and boxes the pages report. */
const wide: ScreenInfo = { id: 6, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 0, 1920, 1049) };
const talkSize = { w: 452, h: 502 }, dropSize = { w: 452, h: 824 }, dockSize = { w: 288, h: 178 };
const talkClicks = [insetsOf(r(52, 16, 384, 460), talkSize)];
const dropClicks = [insetsOf(r(52, 16, 384, 460), dropSize), insetsOf(r(106, 498, 330, 116), dropSize)];
const talkOnly = { ...request('bubble', talkSize.w, talkSize.h), clicks: talkClicks };
const withDrop = { ...request('bubble', dropSize.w, dropSize.h), clicks: dropClicks };
const buttons = request('dock', dockSize.w, dockSize.h);
const standing = (x: number) => r(x - 150, 0, 300, 695), seated = (x: number) => r(x - 150, 30, 300, 475);

/** The columns of her buttons that lie on something to click in the bubble. */
function covering(p: ReturnType<typeof layout>, page: PanelRequest): Rect[] {
  const { frame, side } = p.dock!, card = cardIn(buttons.cardInsets, frame), w = 256;
  const columns = side === 'split' ? [{ ...card, w }, { ...card, x: card.x + card.w - w, w }] : [card];
  return columns.filter((c) => page.clicks.some((k) => overlaps(c, cardIn(k, p.bubble!.frame))));
}

test('her hover buttons never lie on what the user can click beside her: they take her other side, and without room there they do not open', () => {
  const at = (body: Rect, page: PanelRequest) => layout(body, [page, buttons], wide), alone = (body: Rect) => layout(body, [buttons], wide).dock;
  // By the screen's right edge the buttons have only her left, where the talk window and the card are.
  assert.equal(alone(standing(1554))?.side, 'left');
  const stood = at(standing(1554), withDrop);
  assert.equal(stood.dock, undefined, `on the card: ${JSON.stringify(stood)}`);
  assert.deepEqual(stood.bubble, layout(standing(1554), [withDrop], wide).bubble, 'the bubble is not lifted for buttons that do not open');
  const sat = at(seated(1584), withDrop);
  assert.deepEqual([sat.dock, covering(sat, withDrop)], [alone(seated(1584)), []]);
  // The talk window alone goes up over the buttons.
  for (const body of [standing(1554), seated(1584)]) {
    const p = at(body, talkOnly);
    assert.deepEqual([p.dock, covering(p, talkOnly)], [alone(body), []]);
  }
  // In the middle of the screen they flank her; beside the card they are all on the other side.
  assert.equal(alone(standing(960))?.side, 'split');
  const middle = at(standing(960), withDrop);
  assert.deepEqual([middle.bubble?.side, middle.dock?.side, covering(middle, withDrop)], ['right', 'left', []]);
});

class Panel implements FollowPanel {
  isShown = true;
  isFrozen = false;
  isKey = false;
  isDragging = false;
  contentSize: { w: number; h: number } | null;
  cardInsets: CardInsets | null = null;
  clicks: CardInsets[] = [];
  moves: { frame: Rect; by: MoveBy }[] = [];
  anchors: AnchorPayload[] = [];
  tookKey = 0;
  released = 0;
  constructor(size: { w: number; h: number }) { this.contentSize = size; }
  get frame() { return this.moves.at(-1)?.frame ?? null; }
  move(frame: Rect, by: MoveBy) { this.moves.push({ frame, by }); }
  pushAnchor(anchor: AnchorPayload) { this.anchors.push(anchor); }
  takeKey() { this.tookKey += 1; }
  releaseKey() { this.released += 1; }
}

/** Her face is 60 points wide and high, at the top of `body`. */
function sample(body: Rect | null, now: number, hidden = false, moving = false) {
  return { body, stand: null, visual: null, bodyAt: body ? now : null, hidden, frontFullscreen: false, dragging: false, now, screens: [main],
    placement: body, head: body && r(body.x + body.w / 2 - 30, body.y + body.h - 60, 60, 60), moving };
}

test('a renderer stall under ten seconds keeps every panel where it is; one of ten docks them', () => {
  const b = new Panel({ w: 380, h: 200 }), d = new Panel({ w: 212, h: 188 });
  const f = new DesktopFollow({ bubble: b, dock: d }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  f.tick(sample(r(600, 100, 200, 400), 0), { x: 0, y: 0 });
  for (const now of [3.1, 5, 9.9]) {
    f.tick(sample(null, now), { x: 0, y: 0 });
    assert.equal(b.anchors.at(-1)?.docked, null, `at ${now}`);
    assert.equal(b.moves.length, 1, `at ${now}`);
    assert.equal(d.moves.length, 1, `at ${now}`);
  }
  f.tick(sample(null, 11), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, 'stale');
});

/** `run` has her at `body` 30 times a second for `seconds` and gives the panel's last frame. */
function follower(kind: 'bubble' | 'dock') {
  const panel = new Panel(kind === 'bubble' ? { w: 380, h: 200 } : { w: 212, h: 188 }), f = new DesktopFollow({ [kind]: panel }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0;
  const run = (seconds: number, body: (t: number) => Rect, moving = false) => {
    for (const end = now + seconds; now < end; now += 1 / 30) f.tick(sample(body(now), now, false, moving), { x: 0, y: 0 });
    return panel.moves.at(-1)!.frame;
  };
  return { panel, run };
}

test('her breath and her sway move nothing; as she sits down the bubble and the buttons go down with her', () => {
  for (const kind of ['bubble', 'dock'] as const) {
    const { panel, run } = follower(kind);
    const stood = run(1, () => r(600, 100, 200, 400)), moves = panel.moves.length;
    run(8, (t) => r(600 + 4 * Math.sin(2 * t), 100, 200, 400 + 3 * Math.sin(3 * t)));
    assert.equal(panel.moves.length, moves, kind);
    const seated = run(4, () => r(600, 100, 200, 260));
    assert.ok(stood.y - seated.y > 40, `${kind} from ${stood.y} to ${seated.y}`);
    assert.equal(run(4, (t) => r(600, 100, 200, 260 + 3 * Math.sin(3 * t))), seated, kind);
  }
});

test('the bubble goes at her frame rate while she is dragged, walks or her camera turns, not for her breath or under the pointer', () => {
  const panel = new Panel({ w: 380, h: 200 }), f = new DesktopFollow({ bubble: panel }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0;
  const run = (seconds: number, body: (t: number) => Rect, more: object = {}) => {
    let fast = 0, all = 0;
    for (const end = now + seconds; now < end; now += 1 / 30) {
      f.tick({ ...sample(body(now), now), ...more }, { x: 0, y: 0 });
      all += 1;
      if (f.atFrameRate) fast += 1;
    }
    return fast / all;
  };
  const stands = () => r(600, 100, 200, 400);
  run(1, stands);
  assert.equal(run(4, (t) => r(600 + 4 * Math.sin(2 * t), 100, 200, 400 + 3 * Math.sin(3 * t))), 0, 'her breath');
  assert.equal(run(1, stands, { dragging: true }), 1, 'dragged');
  run(1, stands);
  assert.equal(run(1, stands, { moving: true }), 1, 'she walks');
  const from = now;
  const turns = (t: number) => r(600 + 200 * (t - from), 100, 200, 400);
  assert.ok(run(1, turns) > 0.8, 'the camera moves her head');
  const at = turns(now);
  run(1, () => at);
  assert.equal(run(1, () => at), 0, 'at rest');
  panel.isFrozen = true;
  assert.equal(run(1, () => at, { moving: true }), 0, 'held still under the pointer');
  panel.isFrozen = panel.isShown = false;
  assert.equal(run(1, () => at, { moving: true }), 0, 'no panel shows');
});

test('her hover buttons have no room while the bubble they would lie on is held still, nor on a card that comes while they are', () => {
  const b = new Panel(talkSize), d = new Panel(dockSize);
  const f = new DesktopFollow({ bubble: b, dock: d }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0;
  const run = (body: Rect) => {
    for (const end = now + 1; now < end; now += 1 / 30) f.tick({ ...sample(body, now), screens: [wide] }, { x: 0, y: 0 });
    return f.dockHasRoom();
  };
  d.isShown = false;
  b.clicks = talkClicks;
  assert.equal(run(seated(1584)), true);
  // The user types in the talk window: it does not go up.
  b.isKey = true;
  assert.equal(run(seated(1584)), false);
  b.isKey = false;
  assert.equal(run(seated(1584)), true);

  d.isShown = true;
  assert.equal(run(standing(960)), true);
  assert.equal(f.placedCard('dock')?.side, 'split');
  d.isFrozen = true;
  b.contentSize = dropSize;
  b.clicks = dropClicks;
  assert.equal(run(standing(960)), false);
  d.isFrozen = false;
  d.isShown = false;
  assert.equal(run(standing(960)), true, 'they open again on her other side');
  // Held to talk, only that row is left, low enough for both sides: it stays under the pointer.
  const body = r(810, 0, 300, 600);
  d.isShown = true;
  run(body);
  assert.equal(f.placedCard('dock')?.side, 'right');
  d.contentSize = { w: 288, h: 78 };
  d.isFrozen = true;
  run(body);
  assert.equal(f.placedCard('dock')?.side, 'right');
  d.contentSize = dockSize;
  d.isFrozen = false;
  run(body);
  d.isShown = false;
  // Their page is gone after a while unused; the size it had still counts.
  d.contentSize = null;
  assert.equal(run(standing(1554)), false);
});

test('the room her hover buttons need is told in the units of the display she is on, once their page is gone too', () => {
  const second: ScreenInfo = { ...wide, id: wide.id + 1, frame: { ...wide.frame, x: wide.frame.x + wide.frame.w }, visibleFrame: { ...wide.visibleFrame, x: wide.visibleFrame.x + wide.frame.w } };
  const rooms = (first: ScreenInfo) => Array.from({ length: 24 }, (_, i) => {
    const b = new Panel(talkSize), d = new Panel(dockSize);
    const f = new DesktopFollow({ bubble: b, dock: d }, () => {}, () => {}, () => {}, memoryStore(), (s) => (s.id === wide.id ? 2 : 1));
    let now = 0;
    const run = (body: Rect) => {
      for (const end = now + 1; now < end; now += 1 / 30) f.tick({ ...sample(body, now), screens: [wide, second] }, { x: 0, y: 0 });
      return f.dockHasRoom();
    };
    d.isShown = false;
    b.clicks = talkClicks;
    run({ ...standing(900), x: first.frame.x + 900 });
    d.contentSize = null;
    return run({ ...standing(900), x: second.frame.x + 80 * i });
  });
  assert.deepEqual(rooms(wide), rooms(second));
});

test('while she walks the bubble comes along; the buttons wait until she has stopped', () => {
  for (const kind of ['bubble', 'dock'] as const) {
    const { panel, run } = follower(kind), at = (t: number) => r(300 + Math.min(500, 150 * Math.max(0, t - 1)), 100, 200, 400);
    const stood = run(1, at), moves = panel.moves.length, halfway = run(2.5, at, true);
    if (kind === 'bubble') assert.ok(halfway.x - stood.x > 250, `from ${stood.x} to ${halfway.x}`);
    else assert.equal(panel.moves.length, moves);
    run(2, at, true);
    const ended = run(2, at);
    assert.ok(Math.abs(ended.x - stood.x - 500) < 25, `${kind} from ${stood.x} to ${ended.x}`);
  }
});

test('as she walks onto another screen her words and the icons go there with her at once, faded over the seam, and her sway on it moves nothing', () => {
  const left: ScreenInfo = { id: 8, frame: r(-1920, 0, 1920, 1080), visibleFrame: r(-1920, 0, 1920, 1080) };
  const chip = new Panel({ w: 120, h: 60 }), bubble = new Panel({ w: 380, h: 200 }), panels = { chip, bubble };
  const f = new DesktopFollow(panels, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0;
  const at = (x: number, moving: boolean) => f.tick({ ...sample(r(x - 100, 100, 200, 400), now += 1 / 30, false, moving), screens: [wide, left] }, { x: 0, y: 0 });
  for (let i = 0; i < 30; i += 1) at(600, false);
  for (let x = 600; x > -700; x -= 6) {
    at(x, true);
    if (x > -40 && x < 20) continue;
    for (const [kind, { frame }] of Object.entries(panels)) {
      const on = x < 0 ? left : wide;
      assert.ok(inside(frame!, on.visibleFrame), `${kind} is off her screen with her at ${x}: ${JSON.stringify(frame)}`);
      assert.ok(Math.abs(frame!.x + frame!.w / 2 - x) < 420, `${kind} is at ${frame!.x} with her at ${x}`);
    }
  }
  for (const [kind, { moves }] of Object.entries(panels)) {
    const over = moves.filter((m, i) => i > 0 && (m.frame.x + m.frame.w / 2 < 0) !== (moves[i - 1]!.frame.x + moves[i - 1]!.frame.w / 2 < 0));
    assert.deepEqual(over.map((m) => m.by), ['fade'], kind);
  }
  for (let i = 0; i < 60; i += 1) at(-2, false);
  const moves = chip.moves.length + bubble.moves.length;
  for (let i = 0; i < 120; i += 1) at(-2 + 6 * Math.sin(i / 5), false);
  assert.equal(chip.moves.length + bubble.moves.length, moves, 'she sways on the seam');
});

test('with her head over the top edge and her feet under the bottom one her words stay by her', () => {
  const b = new Panel({ w: 380, h: 200 }), f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  for (let i = 0; i < 30; i += 1) f.tick(sample(r(600, -200, 260, 1300), i / 30), { x: 0, y: 0 });
  assert.deepEqual([b.anchors.at(-1)?.docked, b.anchors.at(-1)?.side], [null, 'right']);
  for (let i = 30; i < 60; i += 1) f.tick(sample(r(600, 1000, 260, 1300), i / 30), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, 'offscreen', 'none of her shows');
});

test('with only an edge of her on the screen her words and her buttons are whole on it', () => {
  const at = (body: Rect) => place({ body, head: r(body.x + body.w / 2, body.y + body.h, 0, 0), screen: 1, lastScreen: 1, screens: [main], docked: null, mouse: { x: 0, y: 0 },
    requests: [talkOnly, buttons], memory: null, now: 0, reserved: [], scale: 1, bust: null, face: r(body.x + body.w / 2 - 30, body.y + body.h - 60, 60, 60), holdSides: false,
    pixelsPerDip: () => 1 }).placements;
  for (const body of [r(-290, 0, 300, 695), r(1502, 0, 300, 695), r(600, 940, 300, 695), r(600, -680, 300, 695), r(-290, -680, 300, 695)]) {
    const p = at(body);
    for (const kind of ['bubble', 'dock'] as const) assert.ok(!p[kind] || inside(p[kind].frame, main.visibleFrame), `${kind} with her at ${body.x}, ${body.y}: ${JSON.stringify(p[kind])}`);
    assert.ok(p.bubble);
  }
});

test('the bubble the user types in or points at stays as she jumps, changes display or something takes its place, and comes along once let go', () => {
  const left: ScreenInfo = { id: 8, frame: r(-1920, 0, 1920, 1080), visibleFrame: r(-1920, 0, 1920, 1080) };
  for (const hold of ['isKey', 'isFrozen'] as const) {
    for (const to of [r(1100, 100, 200, 400), r(-900, 100, 200, 400), null]) {
      const b = new Panel({ w: 380, h: 200 }), f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
      let now = 0;
      const run = (body: Rect) => {
        for (const end = now + 1; now < end; now += 1 / 30) f.tick({ ...sample(body, now), screens: [wide, left] }, { x: 0, y: 0 });
        return b.frame!;
      };
      const stood = r(300, 100, 200, 400), from = run(stood), moves = b.moves.length;
      b[hold] = true;
      run(stood);
      const taken = { ...from, h: 40 };
      if (!to) f.reserve([taken]);
      run(to ?? stood);
      assert.equal(b.moves.length, moves, `${hold}: moved to ${JSON.stringify(b.frame)}`);
      // A longer text makes it larger where it is.
      b.contentSize = { w: 380, h: 224 };
      if (to) assert.ok(Math.abs(run(to).x - from.x) < 1, `${hold}: ${JSON.stringify(b.frame)}`);
      b[hold] = false;
      const after = run(to ?? stood);
      if (to) assert.ok(Math.abs(after.x - from.x - (to.x - stood.x)) < 600 && Math.abs(after.x + after.w / 2 - to.x - to.w / 2) < 420, `${hold}: ${JSON.stringify(after)}`);
      else assert.ok(!overlaps(after, taken), `${hold}: still on what is reserved`);
    }
  }
});

test('the bubble the user types in goes to a display that is left as its own is unplugged', () => {
  const left: ScreenInfo = { id: 8, frame: r(-1920, 0, 1920, 1080), visibleFrame: r(-1920, 0, 1920, 1080) };
  const b = new Panel({ w: 380, h: 200 }), f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  let now = 0;
  const run = (body: Rect, screens: ScreenInfo[]) => {
    for (const end = now + 1; now < end; now += 1 / 30) f.tick({ ...sample(body, now), screens }, { x: 0, y: 0 });
    return b.frame!;
  };
  assert.ok(inside(run(r(-900, 100, 200, 400), [wide, left]), left.visibleFrame));
  b.isKey = true;
  const at = run(r(900, 100, 200, 400), [wide]);
  assert.ok(inside(at, wide.visibleFrame), JSON.stringify(at));
});

test('before she is first heard only the box the user opened has a place', () => {
  const chip = new Panel({ w: 120, h: 60 }), bubble = new Panel({ w: 380, h: 200 });
  const f = new DesktopFollow({ chip, bubble }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  f.tick(sample(null, 0), { x: 0, y: 0 });
  assert.deepEqual([chip.moves.length, bubble.moves.length], [0, 0]);
  f.openQuickInput({ kind: 'open', mode: 'input', inputId: 'a' });
  f.tick(sample(null, 0.1), { x: 0, y: 0 });
  assert.deepEqual([chip.moves.length, bubble.moves.length], [0, 1]);
  f.tick(sample(r(600, 100, 200, 400), 0.4), { x: 0, y: 0 });
  assert.deepEqual([chip.moves.length, chip.anchors.at(-1)?.docked], [1, null]);
});

test('when she fills the screen her words and her buttons lie by her face and her chest, not in the corner', () => {
  const body = r(-300, -900, 2100, 1900), face = r(500, 500, 500, 380);
  const p = place({ body, head: r(750, 1000, 0, 0), screen: 1, lastScreen: 1, screens: [main], docked: null, mouse: { x: 0, y: 0 },
    requests: [talkOnly, request('dock', 700, 188)], memory: null, now: 0, reserved: [], scale: 3, bust: null, face, holdSides: false, pixelsPerDip: () => 1 }).placements;
  for (const kind of ['bubble', 'dock'] as const) assert.ok(p[kind]!.docked === null && inside(p[kind]!.frame, main.visibleFrame), `${kind}: ${JSON.stringify(p[kind])}`);
});

test('at the card table the face and the status icons go to her corner and stay through the results, come back as she leaves, and keep where the user put them', () => {
  const mood = new Panel({ w: 100, h: 80 }), chip = new Panel({ w: 120, h: 60 }), offsets = memoryStore();
  const f = new DesktopFollow({ mood, chip }, () => {}, () => {}, () => {}, offsets, () => 1);
  let now = 0;
  const at = (body: Rect) => {
    for (const end = now + 2; now < end; now += 1 / 30) f.tick(sample(body, now), { x: 0, y: 0 });
    const head = { x: body.x + body.w / 2, y: body.y + body.h };
    return [mood, chip].map((p) => {
      const { x, y } = p.moves.at(-1)!.frame;
      return { x: Math.round(x - head.x), y: Math.round(y - head.y) };
    });
  };
  const standing = r(600, 100, 200, 400), middle = r(640, 420, 220, 260), corner = r(1080, 400, 260, 280);
  const [face, icons] = at(standing);
  const { x, y, w, h } = chip.moves.at(-1)!.frame;
  chip.isFrozen = true;
  f.userMoved('chip', { x: x + 70, y: y + 50, w, h });
  chip.isFrozen = false;
  const kept = offsets.get('chip');
  assert.ok(kept, 'the user put the icons beside her');
  // The choice of games, a Dou Dizhu game, its results and the choice again.
  for (const seat of [middle, corner, corner, middle]) {
    const [overHead, beside] = at(seat);
    assert.deepEqual(overHead, face, 'the face stays on her head');
    assert.ok(Math.abs(beside!.x) < 300 && Math.abs(beside!.y) < 300, `the icons stay by her: ${JSON.stringify(beside)}`);
  }
  assert.deepEqual(at(standing), [face, { x: icons!.x + 70, y: icons!.y + 50 }]);
  assert.deepEqual(offsets.get('chip'), kept);
});

test('hidden, the bubble is the subtitle bar under the menu bar; a bubble page with nothing to show learns of the dock', () => {
  const b = new Panel({ w: 380, h: 120 });
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  f.tick(sample(r(600, 100, 200, 400), 0), { x: 0, y: 0 });
  f.tick(sample(null, 0.1, true), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(566, 829, 380, 120));
  assert.equal(b.anchors.at(-1)?.side, 'menubar');
  assert.equal(b.anchors.at(-1)?.docked, 'hidden');
  b.isShown = false;
  f.tick(sample(r(600, 100, 200, 400), 0.2), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, null);
  f.tick(sample(null, 0.3, true), { x: 0, y: 0 });
  assert.equal(b.anchors.at(-1)?.docked, 'hidden');
});

test('the mood bubble stands on her head; without the room, or with a card there, it is not shown and its page hears of it', () => {
  const mood = request('mood', 100, 80);
  assert.deepEqual(layout(r(600, 100, 200, 400), [mood]).mood, { frame: r(650, 500, 100, 80), side: 'above', docked: null });
  assert.equal(layout(r(600, 480, 200, 400), [mood]).mood!.docked, 'noroom', 'under the menu bar');
  const above = { ...request('bubble', 1400, 200, { left: 0, right: 0, top: 0, bottom: 0 }) };
  assert.equal(layout(r(600, 100, 200, 400), [above, mood]).mood!.docked, 'noroom', 'under her words');

  const m = new Panel({ w: 100, h: 80 });
  const f = new DesktopFollow({ mood: m }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
  f.tick(sample(r(600, 480, 200, 400), 0), { x: 0, y: 0 });
  assert.equal(m.anchors.at(-1)?.docked, 'noroom');
  assert.equal(m.moves.length, 0, 'it never flashes in a corner');
  m.isShown = false;
  f.tick(sample(r(600, 480, 200, 400), 0.1), { x: 0, y: 0 });
  assert.equal(m.anchors.at(-1)?.docked, null, 'the next face may try again');
});

test('a pinned status column returns when only its transparent margin is left on a display', () => {
  const left = { id: 2, frame: r(-1920, 0, 1920, 1080), visibleFrame: r(-1920, 0, 1920, 1040) };
  const chip = new Panel({ w: 682, h: 256 });
  const f = new DesktopFollow({ chip }, () => {}, () => {}, () => {}, memoryStore(), (s) => s.id === left.id ? 1.5 : 1);
  let now = 0;
  const tick = (...screens: ScreenInfo[]) => f.tick({ ...sample(r(800, 40, 180, 460), ++now), screens }, { x: 0, y: 0 });
  tick(main, left);
  chip.isFrozen = true;
  f.userMoved('chip', r(-341, 400, 682, 256));
  tick(main);
  assert.ok(overlaps(f.placedCard('chip')!.card, main.visibleFrame), 'part of the column remains on the main display');
  assert.ok(f.placedCard('chip')!.card.x < 0, 'the user can leave it straddling the edge');
  tick(main, left);
  f.userMoved('chip', r(-530, 400, 682, 256));
  tick();
  tick(main, left);
  assert.ok(overlaps(f.placedCard('chip')!.card, left.visibleFrame), 'a transient empty display list keeps the pin');
  tick(main);
  assert.ok(inside(chip.moves.at(-1)!.frame, main.visibleFrame));
  assert.ok(inside(f.placedCard('chip')!.card, main.visibleFrame));
});

test('a presenting card is placed on the first tick with her gesture, which ends once as the card goes; a refused gesture changes nothing', () => {
  for (const reaches of [true, false]) {
    const b = new Panel({ w: 380, h: 200 }), sent: unknown[] = [];
    const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, memoryStore(), () => 1);
    f.onPresent = (...present) => {
      sent.push(present);
      return reaches;
    };
    const tick = (now: number) => f.tick(sample(r(600, 100, 200, 400), now), { x: 0, y: 0 });
    f.present('t1');
    tick(0);
    assert.equal(b.moves.length, 1);
    assert.deepEqual(sent, [['t1', 'right', true]]);
    tick(1);
    b.isShown = false;
    tick(2);
    tick(3);
    f.dismissPresent();
    assert.deepEqual(sent.slice(1), reaches ? [['t1', 'right', false]] : []);
  }
});

function commandFollower() {
  const panels = { bubble: new Panel({ w: 380, h: 120 }), cmd: new Panel({ w: 300, h: 300 }) };
  panels.bubble.isShown = false;
  panels.cmd.isShown = false;
  const commands: Record<string, unknown>[] = [];
  const f = new DesktopFollow(panels, () => {}, (c) => commands.push(c), () => {}, memoryStore(), () => 1);
  return { f, ...panels, commands };
}

test('the wheel takes the keyboard and hands it back once', () => {
  const { f, cmd: c } = commandFollower();
  f.openWheel({ x: 700, y: 500 }, [main], false);
  assert.deepEqual([c.tookKey, f.closesOnOutsideClick], [1, true]);
  f.close();
  f.close();
  assert.deepEqual([c.released, f.closesOnOutsideClick], [1, false]);
});

test('a right click opens the wheel centred on the click, kept on screen, and tells the page where its centre is', () => {
  const { f, cmd: c, commands } = commandFollower();
  c.contentSize = { w: 400, h: 400 };
  f.openWheel({ x: 700, y: 500 }, [main], true);
  assert.deepEqual(commands, [{ kind: 'open', mode: 'ring', id: 1, at: { x: 200, y: 200 } }]);
  c.isShown = true;
  f.tick(sample(r(600, 100, 160, 400), 0), { x: 700, y: 500 });
  assert.deepEqual(c.moves.at(-1)?.frame, r(500, 300, 400, 400));
  f.close();
  // Near her screen's corner the panel stays on screen and the centre moves within it.
  f.openWheel({ x: 100, y: 900 }, [main], true);
  assert.deepEqual(commands.at(-1), { kind: 'open', mode: 'ring', id: 2, at: { x: 92, y: 49 } });
  f.tick(sample(r(600, 100, 160, 400), 0.1), { x: 100, y: 900 });
  assert.deepEqual(c.moves.at(-1)?.frame, r(8, 549, 400, 400));
  f.close();
  // The hot key's wheel sends no centre: the page centres it in its box.
  f.openWheel({ x: 700, y: 500 }, [main], false);
  assert.deepEqual(commands.at(-1), { kind: 'open', mode: 'ring', id: 3 });
});

test('placementToCss and anchorPayload scale toHead and room into CSS px on HiDPI screens', () => {
  assert.deepEqual(placementToCss(r(200, 100, 400, 800), 2), r(100, 50, 200, 400));
  const p = layout(r(600, 100, 200, 400), [bubble]);
  const a = anchorPayload('bubble', p.bubble!, 'settled', r(700, 500, 0, 0), [main], () => 2);
  assert.deepEqual(a.toHead, { dx: -129, dy: -50 });
  // The layout's 8 pt edge is 16 placement units here.
  assert.deepEqual(a.room, { width: 740, height: 463 });
});
