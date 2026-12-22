// Panels the user drags by a drag region: rule 7's user offset and the pin in the layout, the follower's drop, reset and
// 复位浮窗 and the panel window's drag.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { DesktopFollow, type FollowPanel, type OffsetStore } from '../src/common/desktop-follow.ts';
import { type AnchorPayload, type UserOffset, ZERO_INSETS } from '../src/common/desktop-layout.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { OffsetFile } from '../src/main/desktop/offsets.ts';
import { DesktopPanel } from '../src/main/desktop/panel.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } };
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const body = r(600, 100, 200, 400);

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
  const f = new DesktopFollow({ bubble: b }, () => {}, () => {}, () => {}, offsets, () => 1);
  f.tick(sample(body, 0), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
  return { b, f, offsets };
}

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
  b.isDragging = false;
  f.tick(sample(body, 0.3), { x: 0, y: 0 });
  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
  // Dropped far from her it is pinned there; the reset unpins it.
  f.userMoved('bubble', r(1100, 700, 380, 200));
  f.tick(sample(body, 0.4), { x: 0, y: 0 });
  assert.equal(b.moves.at(-1)?.frame.y, 700, 'pinned where it was dropped');
  f.resetOffsets();
  f.tick(sample(body, 0.5), { x: 0, y: 0 });  assert.deepEqual(b.moves.at(-1)?.frame, r(768, 300, 380, 200));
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

test('the panel window: while it glides, a hit test and a drag go by where it shows, not where it is going', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { win, contents, setBounds } = fakeWindow();
  let mouse = { x: 50, y: 50 };
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x',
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

test('the panel window: a mouse down in a drag region moves it with the pointer, not the page; a double click resets it', () => {
  const { win, contents, setBounds } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  // DIPs on a 1000 pt high screen: y flips.
  const toDip = (f: Rect) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h });
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x',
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
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x',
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
  const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x',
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
    assert.deepEqual(store.get('bubble'), { side: 'right', gap: 12, along: -4 });
    assert.equal(lines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
