// The dead zone of her hover buttons. Rects have y up, times are in seconds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Capsule, capsuleHit } from '../src/common/c3.ts';
import { avatarHovered, DOCK_IDLE, dockOpen, type DockState, dockStep, ENTER_GROW, KEEP_GROW } from '../src/common/desktop-hover.ts';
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
      dock: o.dock === undefined ? dock : o.dock, blocked: o.blocked ?? false, held: o.held ?? false, unit: 1 }, now);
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
  h.rest(ON_HER, 0, 0.3);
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
  h.rest(ON_HER, 0.5, 0.5 + 0.3, { blocked: true });
  assert.equal(h.state.phase, 'idle', 'nothing opens while blocked');

  const r = opened();
  r.rest(AWAY, 0.4, 3, { held: true });
  assert.equal(r.state.phase, 'open');
  r.at(AWAY, 3.1);
  assert.equal(r.state.phase, 'leaving', 'the grace starts once the recording ends');
});

test('what the user drags over her from another app opens no buttons, a press on her does not hide them', () => {
  const on = { hit: true, age: 0, hidden: false, dragging: false, clickThroughAll: false, switching: false };
  assert.equal(avatarHovered({ ...on, buttonsDown: true, pointerOnHer: false }), false);
  assert.equal(avatarHovered({ ...on, buttonsDown: true, pointerOnHer: true }), true);
  assert.equal(avatarHovered({ ...on, buttonsDown: false, pointerOnHer: true }), true);
});
