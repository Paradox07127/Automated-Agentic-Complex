import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, BrowserWindowConstructorOptions, Display, Rectangle } from 'electron';
import { DesktopPanel, type PanelOptions } from '../src/main/desktop/panel.ts';
import { makeOverlay, type Overlay, overlayOptions, protectOverlays, watchForeground } from '../src/main/platform/index.ts';
import { dipRect } from '../src/main/platform/screens.ts';

/** A window made with `options`, recording its focusable state and the calls that show or focus it. */
function fakeWindow(options: BrowserWindowConstructorOptions) {
  const calls: string[] = [`made focusable ${options.focusable ?? true}`];
  const contents = Object.assign(new EventEmitter(), { id: 7, send() {}, isDestroyed: () => false, setWindowOpenHandler() {}, focus: () => calls.push('page focus') });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false, isFocused: () => false,
    setFocusable: (on: boolean) => calls.push(`focusable ${on}`), showInactive: () => calls.push('showInactive'),
    show: () => calls.push('show'), focus: () => calls.push('focus'), hide() {}, setIgnoreMouseEvents() {}, setOpacity() {}, destroy() {},
    setBounds(b: typeof bounds) { bounds = b; }, setContentProtection() {},
  });
  return { win: win as unknown as BrowserWindow, calls };
}

function panel(kind: 'bubble' | 'cmd', win: BrowserWindow, o: Partial<PanelOptions> = {}) {
  return new DesktopPanel({ kind, url: 'app://x', group: { request: (_kind, _url, take) => { take(win, false); return () => {}; }, opens: () => null },
    toDip: (f) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h }),
    cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => false, appHidden: () => false, register() {}, unregister() {}, log() {},
    guard: { origin: 'app://x', openExternal() {}, popUpMenu() {}, uiLog: '/nonexistent/ui.log', recordError() {} }, ...o });
}

test('overlay: on Windows her bubble shows without taking focus; 快速输入 turns focusable to take the keyboard, its page focused before it shows so the caret stays in the field', () => {
  const frame = { x: 400, y: 600, w: 380, h: 200 };
  const bubble = fakeWindow(overlayOptions('windows'));
  const b = panel('bubble', bubble.win);
  b.start();
  b.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  b.move(frame, 'set');
  assert.deepEqual(bubble.calls, ['made focusable false', 'focusable false', 'showInactive']);
  b.stop();

  const input = fakeWindow(overlayOptions('windows'));
  const q = panel('cmd', input.win);
  q.start();
  q.takeKey();
  q.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  q.move(frame, 'set');
  assert.deepEqual(input.calls, ['made focusable false', 'focusable false', 'page focus', 'showInactive', 'focusable true', 'focus']);
  q.stop();
});

/** A panel's window as `makeOverlay` leaves it, and whether it is forwarded the pointer's moves now. */
function forwardedWindow(platform: 'mac' | 'windows') {
  const { win } = fakeWindow(overlayOptions(platform));
  let forwarded: boolean | undefined;
  Object.assign(win, { setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, setHiddenInMissionControl() {}, isVisible: () => false,
    setIgnoreMouseEvents: (ignore: boolean, o?: { forward?: boolean }) => { forwarded = ignore && o?.forward === true; } });
  makeOverlay(win, 'bubble', null, platform);
  return { win, forwarded: () => forwarded };
}

test('overlay: on Windows a panel is forwarded the pointer\'s moves only while it shows and the pointer is near what it can click there: the shell stands in every mouse move of the computer while one window is; on the Mac all the time it shows', () => {
  for (const platform of ['windows', 'mac'] as const) {
    const { win, forwarded } = forwardedWindow(platform), away = platform === 'mac';
    let cursor = { x: 0, y: 0 }, passAll = false;
    const b = panel('bubble', win, { platform, cursor: () => cursor, passAll: () => passAll });
    const at = (x: number) => {
      cursor = { x, y: 230 };
      b.tick();
      return forwarded();
    };
    b.start();
    assert.equal(forwarded(), false, 'made');
    // The region is x 400 to 500 of the screen, in a window that goes on to 780.
    for (let i = 0; i < 2; i += 1) {
      b.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 60, drag: false }], []);
      b.move({ x: 400, y: 600, w: 380, h: 200 }, 'set');
      assert.equal(at(199), away, 'shown, the pointer far');
      assert.equal(at(201), true, 'it comes near');
      assert.equal(at(161), true, 'it moves about at the edge');
      assert.equal(at(159), away, 'it leaves');
      assert.equal(at(199), away, 'it moves about at the edge again');
      assert.equal(at(450), false, 'over the region the window has the pointer itself');
      assert.equal(at(510), true, 'just off it');
      assert.equal(at(750), away, 'over the window, far from the region');
      at(510);
      passAll = true;
      assert.equal(at(511), away, 'no click is taken anywhere');
      passAll = false;
      assert.equal(at(510), true);
      b.close();
      assert.equal(forwarded(), false, 'hidden');
      b.tick();
      assert.equal(forwarded(), false, 'hidden, the pointer near');
      cursor = { x: 0, y: 0 };
    }
    b.stop();
    win.emit('closed');
  }
});

test('overlay: how near the pointer is counts in points, on a display of another scale and from one display to the next', () => {
  const display = (id: number, bounds: Rectangle) => ({ id, bounds, workArea: bounds }) as Display;
  // A display at 100 % and right of it one at 200 %.
  const primary = display(1, { x: 0, y: 0, width: 1920, height: 1080 }), second = display(2, { x: 1920, y: 0, width: 1280, height: 720 });
  const { win, forwarded } = forwardedWindow('windows');
  let cursor = { x: 0, y: 0 };
  const b = panel('bubble', win, { platform: 'windows', cursor: () => cursor,
    toDip: dipRect({ getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary,
      screenToDipRect: (_w, r) => ({ x: 1920 + (r.x - 1920) / 2, y: r.y / 2, width: r.width / 2, height: r.height / 2 }) }, 'windows') });
  const at = (x: number) => {
    cursor = { x, y: 110 };
    b.tick();
    return forwarded();
  };
  b.start();
  b.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 60, drag: false }], []);
  // Physical pixels, y up: 100 points right of the edge between the two, 100 under the top.
  b.move({ x: 2120, y: -600, w: 760, h: 400 }, 'set');
  assert.deepEqual(win.getBounds(), { x: 2020, y: 100, width: 380, height: 200 });
  assert.deepEqual([1819, 1821].map(at), [false, true], 'from the other display');
  assert.deepEqual([2500, 2321, 2319].map(at), [false, false, true], 'on its own display');
  b.stop();
  win.emit('closed');
});

/** An HWND as `getNativeWindowHandle` gives it on Windows. */
function hwnd(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

/** The Windows addon's foreground calls, each `giveForeground` recorded in `calls`. */
function foregroundAddon(calls: string[]) {
  return { win: { watchForeground: () => true, giveForeground: (w: number) => { calls.push(`give ${w}`); return true; } } };
}

test('overlay: on Windows the wheel that took key gives the foreground back to the other app\'s window as it hides, so no hidden panel of ours keeps it; on the Mac nothing', (t) => {
  const frame = { x: 400, y: 600, w: 380, h: 200 };
  const input = fakeWindow(overlayOptions('windows'));
  Object.assign(input.win, {
    setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, setHiddenInMissionControl() {}, isVisible: () => false, moveTop() {},
    getNativeWindowHandle: () => hwnd(0x1234),
    hide: () => { input.calls.push('hide'); input.win.emit('hide'); },
  });
  assert.equal(watchForeground(foregroundAddon(input.calls)), true);
  makeOverlay(input.win, 'cmd', null, 'windows');
  const q = panel('cmd', input.win);
  t.after(() => {
    q.stop();
    input.win.emit('closed');
    watchForeground(null);
  });
  q.start();
  q.takeKey();
  q.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  q.move(frame, 'set');
  input.calls.length = 0;
  q.releaseKey();
  // Hidden first: a visible window that turns unfocusable as it loses the foreground would hand it to the next window down.
  assert.deepEqual(input.calls, ['hide', `give ${0x1234}`]);
  input.calls.length = 0;
  assert.equal(watchForeground({ mac: {} }), false);
  input.win.emit('hide');
  assert.deepEqual(input.calls, []);
});

test('overlay: on Windows screen captures leave out each overlay while the setting says so, from its making and at once when that changes; her annotations always; on the Mac no overlay is touched', (t) => {
  let excluded = true;
  protectOverlays(() => excluded);
  const made = (overlay: Overlay, platform: 'mac' | 'windows') => {
    const { win } = fakeWindow(overlayOptions(platform)), protection: boolean[] = [];
    Object.assign(win, { setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, setHiddenInMissionControl() {}, isVisible: () => false,
      setContentProtection: (on: boolean) => protection.push(on) });
    makeOverlay(win, overlay, null, platform);
    t.after(() => win.emit('closed'));
    return { win, protection };
  };
  t.after(() => protectOverlays(() => false));
  const bubble = made('bubble', 'windows'), annotate = made('annotate', 'windows'), mac = made('bubble', 'mac');
  assert.deepEqual(bubble.protection, [true]);
  excluded = false;
  protectOverlays(() => excluded);
  assert.deepEqual(bubble.protection, [true, false]);
  // config.json edited by hand: the next show reads it.
  excluded = true;
  for (const { win } of [bubble, annotate, mac]) win.emit('show');
  assert.deepEqual(bubble.protection, [true, false, true]);
  assert.ok(annotate.protection.length > 0 && annotate.protection.every((on) => on));
  assert.deepEqual(mac.protection, []);
});
