// The pointer on her (src/common/desktop-hover.ts): the capsule hit grown by the enter and keep margins, HostLink.avatarHovered's
// conditions, and the hover buttons' dead zone — 300 ms to open, 600 ms of grace, the corridor and the safe triangle to the
// buttons. Rects are in the placement space (y up), times in seconds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Capsule, capsuleHit } from '../src/common/c3.ts';
import { DOCK_IDLE, dockOpen, type DockState, dockStep, ENTER_GROW, HOVER_DWELL, KEEP_GROW } from '../src/common/desktop-hover.ts';
import type { Rect } from '../src/common/placement.ts';

// Her torso, 80 wide, and a thin leg under it; her box is x 60–140, y −113–240.
const TORSO: Capsule = { ax: 100, ay: 100, bx: 100, by: 200, r: 40 };
const LEG: Capsule = { ax: 100, ay: -100, bx: 100, by: 60, r: 13 };
const BODY: Rect = { x: 60, y: -113, w: 80, h: 353 };
/** The buttons on her right, 16 out from her box. */
const RIGHT: Rect = { x: 156, y: -60, w: 196, h: 156 };
const ON_HER = { x: 100, y: 150 };
const AWAY = { x: 600, y: 600 };
const TICK = 1 / 30;

/** Feeds `dockStep` the samples the assembly would: the grown hits on her capsules, her box and the buttons' card. */
function hover(dock: Rect | null = RIGHT) {
  let s: DockState = DOCK_IDLE;
  const at = (p: { x: number; y: number }, now: number, o: { blocked?: boolean; held?: boolean; dock?: Rect | null } = {}) => {
    s = dockStep(s, { p, enter: capsuleHit(p, [TORSO, LEG], ENTER_GROW), keep: capsuleHit(p, [TORSO, LEG], KEEP_GROW), body: BODY,
      dock: o.dock === undefined ? dock : o.dock, blocked: o.blocked ?? false, held: o.held ?? false }, now);
    return s;
  };
  /** The same point every tick from `from`, and once more at `to`. */
  const rest = (p: { x: number; y: number }, from: number, to: number, o: { blocked?: boolean; held?: boolean } = {}) => {
    for (let t = from; t < to; t += TICK) at(p, t, o);
    return at(p, to, o);
  };
  return { at, rest, get state() { return s; } };
}

/** Open after resting on her from 0 to the dwell. */
function opened(dock: Rect | null = RIGHT) {
  const h = hover(dock);
  h.rest(ON_HER, 0, HOVER_DWELL);
  assert.equal(dockOpen(h.state), true);
  return h;
}

test('dead zone: the pointer passing over her does not open the buttons', () => {
  const h = hover();
  // Across her at about 800 px/s: inside her enter zone for well under the dwell.
  for (let i = 0; i <= 12; i += 1) h.at({ x: 20 + i * 27, y: 150 }, i * TICK);
  h.rest(AWAY, 13 * TICK, 1);
  assert.equal(dockOpen(h.state), false);
  assert.equal(h.state.phase, 'idle');
});

test('dead zone: she moving under a still pointer does not open the buttons; the pointer moving onto her still does', () => {
  // She stands and sits every second under a pointer that has not moved for 10 s.
  const p = { x: 100, y: 260 };
  let s: DockState = DOCK_IDLE, now = 0;
  const tick = (q: { x: number; y: number }, under: boolean) => {
    s = dockStep(s, { p: q, enter: under, keep: under, body: BODY, dock: RIGHT, blocked: false, held: false }, now);
    now += TICK;
    return s;
  };
  while (now < 10) tick(p, false);
  for (let i = 0; i < 10 * 30; i += 1) {
    tick(p, Math.floor(i / 30) % 2 === 0);
    assert.equal(s.phase, 'idle', `still pointer, tick ${i}`);
  }
  // A 1 px move onto her arms and opens after the usual dwell.
  const start = now;
  tick({ x: 101, y: 260 }, true);
  assert.equal(s.phase, 'arming');
  while (now - start < HOVER_DWELL - 1e-9) {
    assert.equal(dockOpen(s), false);
    tick({ x: 101, y: 260 }, true);
  }
  tick({ x: 101, y: 260 }, true);
  assert.equal(s.phase, 'open');
});

test('dead zone: a pointer still for just over the dwell does not arm when she moves under it; one held still through a drag opens them once let go', () => {
  const p = { x: 100, y: 260 };
  let s: DockState = DOCK_IDLE, now = 0;
  const tick = (under: boolean, blocked = false) => {
    s = dockStep(s, { p, enter: under, keep: under, body: BODY, dock: RIGHT, blocked, held: false }, now);
    now += TICK;
  };
  tick(false);
  while (now <= HOVER_DWELL + TICK) tick(false);
  tick(true);
  assert.equal(s.phase, 'idle');
  // Dragged, then held still for half a second before the button goes up: the buttons open after the usual dwell.
  for (let i = 0; i < 30; i += 1) tick(true, true);
  const let_go = now;
  tick(true);
  assert.equal(s.phase, 'arming');
  while (now - let_go < HOVER_DWELL + TICK) tick(true);
  assert.equal(s.phase, 'open');
});

test('dead zone: along the corridor from her box to the buttons they stay', () => {
  const h = opened();
  // By her leg, out of its keep zone (13 + 24) but between her box (140) and the buttons (156).
  h.at({ x: 120, y: 0 }, 0.4);
  for (let i = 0; i < 6; i += 1) h.at({ x: 145 + i, y: 0 }, 0.45 + i * TICK);
  assert.equal(h.state.phase, 'open');
  h.at({ x: 160, y: 0 }, 0.7);
  assert.equal(h.state.phase, 'open');
});

test('dead zone: dragged, hidden or click-through closes them at once; recording holds them', () => {
  const h = opened();
  h.at(ON_HER, 0.4, { blocked: true });
  assert.equal(h.state.phase, 'idle');
  h.rest(ON_HER, 0.5, 0.5 + HOVER_DWELL, { blocked: true });
  assert.equal(h.state.phase, 'idle', 'nothing opens while blocked');

  const r = opened();
  r.rest(AWAY, 0.4, 3, { held: true });
  assert.equal(r.state.phase, 'open');
  r.at(AWAY, 3.1);
  assert.equal(r.state.phase, 'leaving', 'the grace starts once the recording ends');
});
