// Panels the user drags by a drag region: rule 7's user offset and the pin in the layout, the follower's drop, reset and
// 复位浮窗 and the panel window's drag.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { DesktopFollow, type FollowPanel, type OffsetStore } from '../src/common/desktop-follow.ts';
import {
  type AnchorPayload, keepOutOf, offsetFrame, type PanelRequest, place, type UserOffset, userOffset, ZERO_INSETS,
} from '../src/common/desktop-layout.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { OffsetFile } from '../src/main/desktop/offsets.ts';
import { DesktopPanel } from '../src/main/desktop/panel.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const side: ScreenInfo = { id: 2, frame: { x: 1512, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1512, y: 0, w: 1920, h: 1055 } };
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const body = r(600, 100, 200, 400);
const bubble = (o: Partial<PanelRequest> = {}): PanelRequest => ({ kind: 'bubble', size: { w: 380, h: 200 }, cardInsets: ZERO_INSETS, visible: true, ...o });

test('a drop keeps the side with the widest gap from her keep-out, measured along from her head', () => {
  const k = keepOutOf('bubble', body, r(700, 500, 0, 0), 1);
  assert.deepEqual(k, r(640, 92, 120, 416));
  const o = userOffset(r(900, 300, 380, 200), k, r(700, 500, 0, 0));
  assert.deepEqual(o, { side: 'right', gap: 140, along: -200 });
  assert.deepEqual(offsetFrame(o, { w: 380, h: 200 }, k, r(700, 500, 0, 0)), r(900, 300, 380, 200));
  assert.deepEqual(offsetFrame({ side: 'below', gap: 20, along: -100 }, { w: 352, h: 80 }, k, r(700, 500, 0, 0)), r(600, -8, 352, 80));
});

test('rule 7: a user offset places the panel there, kept on screen; one whose card lands on her takes the default slot', () => {
  const at = (userOffsetOf: UserOffset) => place({ body, screens: [main], requests: [bubble({ userOffset: userOffsetOf })] });
  let { placements: p, memory } = at({ side: 'right', gap: 40, along: -150 });
  assert.deepEqual(p.bubble, { frame: r(800, 350, 380, 200), side: 'right', docked: null, far: false });
  assert.deepEqual(memory.bubble, { side: 'right', candidate: null, since: 0, hiddenAt: null });
  ({ placements: p } = at({ side: 'right', gap: 40, along: 500 }));
  assert.deepEqual(p.bubble?.frame, r(800, 749, 380, 200));
  ({ placements: p } = at({ side: 'right', gap: -100, along: -150 }));
  assert.deepEqual(p.bubble?.frame, r(768, 300, 380, 200));
  // The dock takes its offset as well.
  ({ placements: p } = place({ body, screens: [main], requests: [{ kind: 'dock', size: { w: 212, h: 188 }, cardInsets: ZERO_INSETS, visible: true,
    userOffset: { side: 'right', gap: 40, along: -150 } }] }));
  assert.deepEqual(p.dock, { frame: r(796, 350, 212, 188), side: 'right', docked: null, far: false });
});

test('a pinned panel sits at its top-left, far from her, and the dock does not lift it', () => {
  const { placements: p } = place({ body, screens: [main], requests: [bubble({ pin: { x: 100, y: 900 } }),
    { kind: 'dock', size: { w: 212, h: 188 }, cardInsets: ZERO_INSETS, visible: true }] });
  assert.deepEqual(p.bubble, { frame: r(100, 700, 380, 200), side: 'left', docked: null, far: true });
});

class Panel implements FollowPanel {
  isShown = true;
  isFrozen = false;
  isKey = false;
  isDragging = false;
  contentSize = { w: 380, h: 200 };
  cardInsets = ZERO_INSETS;
  moves: { frame: Rect; animated: boolean }[] = [];
  anchors: AnchorPayload[] = [];
  move(frame: Rect, animated: boolean) { this.moves.push({ frame, animated }); }
  setAlpha() {}
  pushAnchor(anchor: AnchorPayload) { this.anchors.push(anchor); }
  takeKey() {}
  releaseKey() {}
}

class Offsets implements OffsetStore {
  saved = new Map<string, UserOffset>();
  get(kind: string) { return this.saved.get(kind) ?? null; }
  set(kind: string, o: UserOffset) { this.saved.set(kind, o); }
  clear(kind: string) { this.saved.delete(kind); }
}

function sample(b: Rect | null, now: number, screens: ScreenInfo[] = [main]) {
  return { body: b, bodyAt: b ? now : null, hidden: false, frontFullscreen: false, dragging: false, now, screens, placement: null,
    figure: 'si/default', visual: null };
}

function dragged() {
  const b = new Panel(), offsets = new Offsets();
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, offsets);
  f.tick(sample(body, 0), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
  return { b, f, offsets };
}

test('a drop next to the default slot snaps back to it and keeps no offset', () => {
  const { b, f, offsets } = dragged();
  offsets.set('bubble', { side: 'right', gap: 50, along: 0 });
  f.userMoved('bubble', r(776, 305, 380, 200));
  assert.equal(offsets.get('bubble'), null);
  f.tick(sample(body, 0.1), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1), { frame: r(768, 300, 380, 200), animated: true });
});

test('a drop beside her keeps its gap, at most 240, and the panel follows her with it', () => {
  const { b, f, offsets } = dragged();
  f.userMoved('bubble', r(900, 330, 380, 200));
  assert.deepEqual(offsets.get('bubble'), { side: 'right', gap: 140, along: -170 });
  f.userMoved('bubble', r(1050, 330, 380, 200));
  assert.deepEqual(offsets.get('bubble'), { side: 'right', gap: 240, along: -170 });
  f.tick(sample(body, 0.1), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(1000, 330, 380, 200));
  // She walks 300 to the left: the panel keeps the offset from her new box.
  for (let t = 0.2; t < 3; t += 0.1) f.tick(sample(r(300, 100, 200, 400), t), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(700, 330, 380, 200));
});

test('a drop more than 400 from her pins the panel until it is reset or she stands on another display', () => {
  const { b, f, offsets } = dragged();
  f.userMoved('bubble', r(1120, 800, 380, 200));
  assert.equal(offsets.get('bubble'), null);
  // The user left it there: it is not moved, and its page points at her from afar.
  f.tick(sample(body, 0.1), { x: 0, y: 0 });
  assert.equal(b.moves.length, 1);
  assert.equal(b.anchors.at(-1)?.far, true);
  f.resetOffset('bubble');
  f.tick(sample(body, 0.2), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
  f.userMoved('bubble', r(1120, 800, 380, 200));
  f.tick(sample(body, 0.3), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
  for (let t = 0.4; t < 3; t += 0.1) f.tick(sample(r(2000, 100, 200, 400), t, [main, side]), { x: 0, y: 0 });
  assert.notDeepEqual(b.moves.at(-1)?.frame, r(1120, 800, 380, 200));
  assert.ok(b.moves.at(-1)!.frame.x > 1512);
});

test('复位浮窗 drops every offset and pin; a panel the user is dragging is not moved', () => {
  const { b, f, offsets } = dragged();
  f.userMoved('bubble', r(900, 330, 380, 200));
  f.tick(sample(body, 0.1), { x: 0, y: 0 });
  const moves = b.moves.length;
  b.isDragging = true;
  f.resetOffsets();
  assert.equal(offsets.get('bubble'), null);
  f.tick(sample(body, 0.2), { x: 0, y: 0 });
  assert.equal(b.moves.length, moves);
});

/** A BrowserWindow with the calls DesktopPanel makes, and its contents' `before-mouse-event`; `sent`, the input events
 *  sent to the page, each with whether its own `before-mouse-event` was prevented. */
function fakeWindow() {
  const emitter = new EventEmitter();
  const sent: Record<string, unknown>[] = [];
  const contents = Object.assign(emitter, { id: 7, send() {}, isDestroyed: () => false,
    // Electron emits `before-mouse-event` for a sent mouse event before sendInputEvent returns.
    sendInputEvent(input: Record<string, unknown>) {
      let prevented = false;
      emitter.emit('before-mouse-event', { preventDefault: () => { prevented = true; } }, input);
      sent.push({ ...input, prevented });
    } });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const setBounds: { x: number; y: number; width: number; height: number }[] = [];
  const animated: boolean[] = [];
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, setFocusable() {}, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false,
    isFocused: () => false, showInactive() {}, hide() {}, setIgnoreMouseEvents(_ignore: boolean) {}, setOpacity() {}, focus() {}, destroy() {},
    setBounds(b: typeof bounds, animate?: boolean) { bounds = b; setBounds.push(b); animated.push(animate === true); },
  });
  return { win, contents, setBounds, animated, sent };
}

test('the panel window: an animated move glides there from the timer, never through the blocking native animation', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, setBounds, animated } = fakeWindow();
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.move(r(100, 100, 300, 200), false);
  p.move(r(500, 300, 300, 200), true);
  t.mock.timers.tick(150);
  const mid = setBounds.at(-1)!;
  assert.ok(mid.x > 100 && mid.x < 500 && mid.y > 100 && mid.y < 300, `half way at ${JSON.stringify(mid)}`);
  t.mock.timers.tick(300);
  assert.deepEqual(setBounds.at(-1), { x: 500, y: 300, width: 300, height: 200 });
  assert.ok(!animated.includes(true));
  const calls = setBounds.length;
  t.mock.timers.tick(200);
  assert.equal(setBounds.length, calls, 'the glide stops at its target');
  p.stop();
});

test('the panel window: while it glides, a hit test and a drag go by where it shows, not where it is going', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, contents, setBounds } = fakeWindow();
  let mouse = { x: 50, y: 50 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => ({ x: 5000, y: 5000 }), mouse: () => mouse, passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 20, drag: true }], []);
  p.move(r(0, 0, 100, 100), false);
  p.move(r(800, 0, 100, 100), true);
  t.mock.timers.tick(200);
  const shown = setBounds.at(-1)!;
  assert.ok(shown.x > 0 && shown.x < 800, `under way at ${shown.x}`);
  assert.equal(p.contains({ x: shown.x + 50, y: 50 }), true);
  assert.equal(p.contains({ x: 850, y: 50 }), false);
  const event = (type: string) => contents.emit('before-mouse-event', { preventDefault() {} }, { type, button: 'left', x: 10, y: 10, clickCount: 1 });
  event('mouseDown');
  mouse = { x: 60, y: 50 };
  event('mouseMove');
  assert.deepEqual(setBounds.at(-1), { ...shown, x: shown.x + 10 });
  event('mouseUp');
  p.stop();
});

test('the panel window: a glide holds while the pointer freezes the panel and goes on after it thaws', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, setBounds } = fakeWindow();
  let cursor = { x: 2000, y: 2000 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => cursor, mouse: () => cursor, passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(0, 0, 100, 100), false);
  p.move(r(800, 0, 100, 100), true);
  t.mock.timers.tick(200);
  const held = setBounds.at(-1)!;
  cursor = { x: held.x + 50, y: 50 };
  p.tick();
  assert.equal(p.isFrozen, true);
  t.mock.timers.tick(1000);
  assert.deepEqual(setBounds.at(-1), held, 'it does not move out from under the pointer');
  cursor = { x: 2000, y: 2000 };
  p.tick();
  t.mock.timers.tick(500);
  p.tick();
  assert.equal(p.isFrozen, false);
  t.mock.timers.tick(1000);
  assert.deepEqual(setBounds.at(-1), { x: 800, y: 0, width: 100, height: 100 });
  p.stop();
});

test('the panel window: a frozen panel still takes a new size that keeps its top-left', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, setBounds } = fakeWindow();
  const cursor = { x: 50, y: 50 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => cursor, mouse: () => cursor, passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(0, 0, 100, 100), false);
  p.tick();
  assert.equal(p.isFrozen, true);
  p.move(r(0, 0, 100, 140), true);
  t.mock.timers.tick(1000);
  assert.deepEqual(setBounds.at(-1), { x: 0, y: 0, width: 100, height: 140 });
  p.stop();
});

test('the panel window: a frozen panel takes a new size that moves its top-left too, so its page is never cut', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, setBounds } = fakeWindow();
  const cursor = { x: 50, y: 50 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => cursor, mouse: () => cursor, passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(200, 200, 100, 100), false);
  cursor.x = 250;
  cursor.y = 250;
  p.tick();
  assert.equal(p.isFrozen, true);
  p.move(r(150, 120, 150, 180), true);
  t.mock.timers.tick(1000);
  assert.deepEqual(setBounds.at(-1), { x: 150, y: 120, width: 150, height: 180 });
  p.stop();
});

test('the panel window: a wall clock set back during a glide moves it no further than its target', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let mono = 0, wall = 100_000;
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Date, 'now', () => wall);
  const tick = (ms: number) => {
    for (let i = 0; i < ms; i += 1) {
      mono += 1;
      wall += 1;
      t.mock.timers.tick(1);
    }
  };
  const { win, setBounds } = fakeWindow();
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => ({ x: 5000, y: 5000 }), mouse: () => ({ x: 5000, y: 5000 }), passAll: () => false, register() {}, unregister() {}, log() {} });
  p.start();
  p.move(r(0, 0, 100, 100), false);
  p.move(r(800, 0, 100, 100), true);
  tick(100);
  wall -= 60_000;
  tick(1000);
  assert.ok(setBounds.every((b) => b.x >= 0 && b.x <= 800), JSON.stringify(setBounds.map((b) => b.x)));
  assert.equal(setBounds.at(-1)!.x, 800);
  p.stop();
});

test('the panel window: a mouse down in a drag region moves it with the pointer, not the page; a double click resets it', () => {
  const { win, contents, setBounds } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  // DIPs on a 1000 pt high screen: y flips.
  const toDip = (f: Rect) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h });
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip, cursor: () => ({ x: 0, y: 0 }), mouse: () => mouse, passAll: () => false, register() {},
    unregister() {}, log() {} });
  const moved: Rect[] = [];
  let resets = 0;
  p.onUserMoved = (f) => moved.push(f);
  p.onResetOffset = () => { resets += 1; };
  p.start();
  p.setInteractiveRegions([{ x: 10, y: 10, width: 200, height: 20, drag: true }, { x: 10, y: 40, width: 200, height: 100, drag: false }], []);
  p.move(r(400, 600, 380, 200), false);
  const event = (type: string, x: number, y: number, clickCount = 1) => {
    let prevented = false;
    contents.emit('before-mouse-event', { preventDefault: () => { prevented = true; } }, { type, button: 'left', x, y, clickCount });
    return prevented;
  };
  // A press on the page's other region reaches the page.
  assert.equal(event('mouseDown', 50, 60), false);
  assert.equal(p.isDragging, false);
  event('mouseUp', 50, 60);
  assert.equal(event('mouseDown', 50, 20), true);
  assert.equal(p.isDragging, false, 'a press drags only once the pointer travels');
  mouse = { x: 530, y: 480 };
  assert.equal(event('mouseMove', 50, 20), true);
  assert.deepEqual(setBounds.at(-1), { x: 430, y: 220, width: 380, height: 200 });
  assert.equal(event('mouseUp', 50, 20), true);
  assert.equal(p.isDragging, false);
  assert.deepEqual(moved, [r(430, 580, 380, 200)]);
  // A press and release without travel is no move.
  event('mouseDown', 50, 20);
  event('mouseUp', 50, 20);
  assert.equal(moved.length, 1);
  assert.equal(event('mouseDown', 50, 20, 2), true);
  assert.equal(resets, 1);
  assert.equal(p.isDragging, false);
});

test('the panel window: a press in a drag region that travels 4 pt or less reaches the page as a click there; past that it drags', () => {
  const { win, contents, setBounds, sent } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => ({ x: 0, y: 0 }), mouse: () => mouse, passAll: () => false, register() {}, unregister() {}, log() {} });
  const moved: Rect[] = [];
  let resets = 0;
  p.onUserMoved = (f) => moved.push(f);
  p.onResetOffset = () => { resets += 1; };
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: true }], []);
  p.move(r(400, 600, 300, 200), false);
  const placed = setBounds.length;
  const event = (type: string, x: number, y: number, clickCount = 1) => {
    let prevented = false;
    contents.emit('before-mouse-event', { preventDefault: () => { prevented = true; } }, { type, button: 'left', x, y, clickCount });
    return prevented;
  };
  assert.equal(event('mouseDown', 120, 40), true);
  assert.notEqual(p.lastRegionClick, null);
  mouse = { x: 503, y: 500 };
  event('mouseMove', 123, 40);
  assert.equal(p.isDragging, false);
  assert.equal(event('mouseUp', 123, 40), true);
  assert.deepEqual(sent, [{ type: 'mouseDown', x: 120, y: 40, button: 'left', clickCount: 1, prevented: false },
    { type: 'mouseUp', x: 120, y: 40, button: 'left', clickCount: 1, prevented: false }]);
  assert.equal(setBounds.length, placed);
  assert.deepEqual(moved, []);
  mouse = { x: 500, y: 500 };
  event('mouseDown', 120, 40);
  mouse = { x: 510, y: 500 };
  assert.equal(event('mouseMove', 130, 40), true);
  assert.equal(p.isDragging, true);
  assert.deepEqual(setBounds.at(-1), { x: 410, y: 600, width: 300, height: 200 });
  assert.equal(event('mouseUp', 130, 40), true);
  assert.deepEqual(moved, [r(410, 600, 300, 200)]);
  assert.equal(sent.length, 2, 'a drag is no click');
  assert.equal(event('mouseDown', 130, 40, 2), true);
  assert.equal(resets, 1);
  assert.equal(sent.length, 2);
  p.stop();
});

test('the panel window: while click-through-all is on the pointer over a region clicks through too', () => {
  const { win } = fakeWindow();
  const ignored: boolean[] = [];
  win.setIgnoreMouseEvents = (ignore: boolean) => { ignored.push(ignore); };
  let passAll = false;
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => ({ x: 150, y: 150 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => passAll, register() {}, unregister() {}, log() {} });
  p.start();
  p.setInteractiveRegions([{ x: 10, y: 10, width: 200, height: 100, drag: false }], []);
  p.move(r(100, 100, 300, 200), false);
  assert.deepEqual(ignored, [false], 'the pointer is over the region');
  passAll = true;
  p.tick();
  assert.deepEqual(ignored, [false, true]);
  passAll = false;
  p.tick();
  assert.deepEqual(ignored, [false, true, false]);
  // Moving/resizing the interactive region while keeping the same count must still update ignoreMouseEvents.
  p.setInteractiveRegions([{ x: 300, y: 10, width: 100, height: 100, drag: false }], []);
  p.tick();
  assert.deepEqual(ignored, [false, true, false, true]);
});

test('OffsetFile caches parsed offsets by mtime and updates the cache on set/clear', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-'));
  try {
    const file = join(dir, 'offsets.json');
    const store = new OffsetFile(file, () => {});
    assert.equal(store.get('bubble'), null);
    store.set('bubble', { side: 'right', gap: 12, along: -4 });
    assert.deepEqual(store.get('bubble'), { side: 'right', gap: 12, along: -4 });
    // A later write by someone else: its mtime differs from the store's own, which a write in the same tick may not.
    const next = { 'desktopPanelOffset.v3.dock': { side: 'left', gap: 20, along: 5 } };
    const before = statSync(file).mtime;
    writeFileSync(file, JSON.stringify(next));
    utimesSync(file, before, new Date(before.getTime() + 2000));
    assert.deepEqual(store.get('dock'), { side: 'left', gap: 20, along: 5 });
    store.clear('dock');
    assert.equal(store.get('dock'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OffsetFile moves a file that does not parse as an object to <name>.unreadable once, and the next set writes a valid one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-'));
  try {
    const file = join(dir, 'offsets.json'), lines: string[] = [];
    writeFileSync(file, '{"desktopPanelOffset.v3.dock":');
    writeFileSync(`${file}.unreadable`, 'older');
    const store = new OffsetFile(file, (l) => lines.push(l));
    assert.equal(store.get('dock'), null);
    assert.equal(store.get('bubble'), null);
    assert.equal(readFileSync(`${file}.unreadable`, 'utf8'), '{"desktopPanelOffset.v3.dock":');
    assert.deepEqual(lines, [`DESKTOP offsets_unreadable moved ${file} to ${file}.unreadable`]);
    store.set('bubble', { side: 'right', gap: 12, along: -4 });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { 'desktopPanelOffset.v3.bubble': { side: 'right', gap: 12, along: -4 } });
    writeFileSync(file, '[]');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(store.get('bubble'), null);
    assert.equal(readFileSync(`${file}.unreadable`, 'utf8'), '[]');
    assert.equal(lines.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
