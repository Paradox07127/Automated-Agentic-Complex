// A desktop panel's window options (src/main/platform/index.ts `overlayOptions`) and a DesktopPanel on them: on Windows
// unfocusable from the start and shown without activating; 快速输入's panel still takes the keyboard, and a window that took it
// gives the foreground back as it lets go.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { DesktopPanel } from '../src/main/desktop/panel.ts';
import { makeOverlay, OVERLAY_LEVELS, overlayOptions, preparingWindowOptions, releaseKeyWindow, watchForeground } from '../src/main/platform/index.ts';

test('overlay levels: 调整大小 and 调整镜头 over her hover buttons and the bubble, the command layer and the console over every other overlay', () => {
  const L = OVERLAY_LEVELS;
  for (const frame of [L.resize, L.camera]) for (const below of [L.dock, L.bubble, L.chip]) assert.ok(frame > below);
  assert.ok(L.dock > L.bubble && L.dock > L.chip);
  // NSPopUpMenuWindowLevel (101) over the avatar's status level (25).
  assert.deepEqual([L.cmd, L.console], [76, 76]);
  for (const [name, level] of Object.entries(L)) if (name !== 'cmd' && name !== 'console') assert.ok(L.cmd > level, name);
  const calls: unknown[][] = [];
  const win = { setAlwaysOnTop: (...a: unknown[]) => calls.push(a), setVisibleOnAllWorkspaces() {}, setIgnoreMouseEvents() {},
    setHiddenInMissionControl() {} } as unknown as BrowserWindow;
  makeOverlay(win, 'resize', null, 'mac');
  makeOverlay(win, 'cmd', null, 'mac');
  assert.deepEqual(calls, [[true, 'status', L.resize], [true, 'status', L.cmd]]);
});

test('overlay: on Windows each overlay that shows or takes key raises the shown ones, lowest level first, over the avatar window', () => {
  const raised: string[] = [];
  const shown = new Set<string>();
  const levels: unknown[] = [];
  const make = (name: string) => Object.assign(new EventEmitter(), {
    setAlwaysOnTop: (_on: boolean, level: unknown) => levels.push(level), setVisibleOnAllWorkspaces() {}, setIgnoreMouseEvents() {}, setHiddenInMissionControl() {},
    isDestroyed: () => false, isVisible: () => shown.has(name), moveTop: () => raised.push(name),
  });
  const cmd = make('cmd'), bubble = make('bubble'), resize = make('resize'), mac = make('mac-cmd');
  makeOverlay(cmd as unknown as BrowserWindow, 'cmd', null, 'windows');
  makeOverlay(bubble as unknown as BrowserWindow, 'bubble', null, 'windows');
  makeOverlay(resize as unknown as BrowserWindow, 'resize', null, 'windows');
  makeOverlay(mac as unknown as BrowserWindow, 'cmd', null, 'mac');
  // Electron puts a Windows window at 'status' and the other macOS panel levels behind the taskbar, out of the topmost band.
  assert.deepEqual(levels, ['screen-saver', 'screen-saver', 'screen-saver', 'status']);
  shown.add('bubble').add('cmd');
  cmd.emit('show');
  assert.deepEqual(raised, ['bubble', 'cmd']);
  // Taking key sends it behind the avatar again, so its focus raises them too.
  raised.length = 0;
  cmd.emit('focus');
  assert.deepEqual(raised, ['bubble', 'cmd']);
  // A closed overlay is left out; the Mac's levels keep their order without it.
  raised.length = 0;
  bubble.emit('closed');
  shown.add('mac-cmd');
  mac.emit('show');
  assert.deepEqual(raised, []);
  cmd.emit('show');
  assert.deepEqual(raised, ['cmd']);
  for (const w of [cmd, resize, mac]) w.emit('closed');
});

test('overlay: on Windows a panel window is made unfocusable and a tool window, out of the taskbar and Alt+Tab even while it takes key; on the Mac it is a panel', () => {
  const windows = overlayOptions('windows');
  assert.equal(windows.focusable, false);
  assert.equal(windows.skipTaskbar, true);
  // Electron's only way to WS_EX_TOOLWINDOW; skipTaskbar is undone by setFocusable(true).
  assert.equal(windows.type, 'toolbar');
  const mac = overlayOptions('mac');
  assert.equal(mac.type, 'panel');
  assert.equal(mac.focusable, undefined);
});

test('preparing window: on Windows a tool window out of the taskbar and Alt+Tab; on the Mac a plain window', () => {
  const windows = preparingWindowOptions('windows');
  assert.equal(windows.type, 'toolbar');
  assert.equal(windows.skipTaskbar, true);
  assert.deepEqual(preparingWindowOptions('mac'), {});
});

/** A window made with `options`, recording its focusable state and the calls that show or focus it. */
function fakeWindow(options: BrowserWindowConstructorOptions) {
  const calls: string[] = [`made focusable ${options.focusable ?? true}`];
  const contents = Object.assign(new EventEmitter(), { id: 7, send() {}, isDestroyed: () => false });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false, isFocused: () => false,
    setFocusable: (on: boolean) => calls.push(`focusable ${on}`), showInactive: () => calls.push('showInactive'),
    show: () => calls.push('show'), focus: () => calls.push('focus'), hide() {}, setIgnoreMouseEvents() {}, setOpacity() {}, destroy() {},
    setBounds(b: typeof bounds) { bounds = b; },
  });
  return { win: win as unknown as BrowserWindow, calls };
}

function panel(route: string, win: BrowserWindow | (() => BrowserWindow), log: (line: string) => void = () => {}) {
  return new DesktopPanel({ kind: route === '/cmd' ? 'cmd' : 'bubble', route, url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => {
      take(typeof win === 'function' ? win() : win, false);
      return () => {};
    }, toDip: (f) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h }),
    cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => false, register() {}, unregister() {}, log });
}

test('overlay: on Windows her bubble shows without taking focus; 快速输入 turns focusable to take the keyboard', () => {
  const frame = { x: 400, y: 600, w: 380, h: 200 };
  const bubble = fakeWindow(overlayOptions('windows'));
  const b = panel('/bubble', bubble.win);
  b.start();
  b.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  b.move(frame, false);
  assert.deepEqual(bubble.calls, ['made focusable false', 'focusable false', 'showInactive']);
  b.stop();

  const input = fakeWindow(overlayOptions('windows'));
  const q = panel('/cmd', input.win);
  q.start();
  q.takeKey();
  q.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  q.move(frame, false);
  assert.deepEqual(input.calls, ['made focusable false', 'focusable false', 'showInactive', 'focusable true', 'focus']);
  q.stop();
});

test('overlay: the command panel closed hides and shrinks back to 100×100 where it was; it opens again at its layer\'s frame', () => {
  const cmd = fakeWindow(overlayOptions('mac'));
  const q = panel('/cmd', cmd.win);
  q.start();
  const open = () => {
    q.takeKey();
    q.setInteractiveRegions([{ x: 0, y: 0, width: 336, height: 356, drag: false }], []);
    q.move({ x: 400, y: 300, w: 336, h: 356 }, false);
  };
  open();
  assert.deepEqual(cmd.win.getBounds(), { x: 400, y: 344, width: 336, height: 356 });
  q.releaseKey();
  assert.equal(q.isShown, false);
  assert.deepEqual(cmd.win.getBounds(), { x: 400, y: 344, width: 100, height: 100 });
  open();
  q.close();
  assert.deepEqual(cmd.win.getBounds(), { x: 400, y: 344, width: 100, height: 100 });
  open();
  assert.deepEqual(cmd.win.getBounds(), { x: 400, y: 344, width: 336, height: 356 });
  q.stop();
});

test('overlay: a panel whose page crashed loads it again, hidden and without the regions the old page reported', () => {
  const w = fakeWindow(overlayOptions('mac'));
  let loads = 0;
  Object.assign(w.win, { loadURL: async () => { loads += 1; } });
  const p = panel('/bubble', w.win);
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  p.move({ x: 400, y: 600, w: 380, h: 200 }, false);
  assert.ok(p.isShown);
  w.win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  assert.equal(loads, 2);
  assert.equal(p.isShown, false);
  p.setInteractiveRegions([], []);
  assert.equal(p.isShown, false, 'no region of the crashed page shows it');
  p.stop();
});

test('overlay: a page that crashes a fourth time within 60 s is not loaded again; a new window loads its crashes afresh', () => {
  let loads = 0;
  const made = () => {
    const w = fakeWindow(overlayOptions('mac'));
    Object.assign(w.win, { loadURL: async () => { loads += 1; } });
    return w.win;
  };
  let win = made();
  const lines: string[] = [];
  const p = panel('/bubble', () => win, (line) => lines.push(line));
  p.start();
  const crash = () => win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  for (let i = 0; i < 4; i += 1) crash();
  assert.equal(loads, 1 + 3);
  assert.equal(lines.filter((l) => l.includes('not loaded again')).length, 1);
  p.stop();
  win = made();
  loads = 0;
  p.start();
  crash();
  assert.equal(loads, 1 + 1);
  p.stop();
});

/** An HWND as `getNativeWindowHandle` gives it on Windows. */
function hwnd(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

/** The Windows addon's foreground calls, each `giveForeground` recorded in `calls` and answered `given`. */
function foregroundAddon(calls: string[], given = () => true) {
  return { pipe: { watchForeground: () => true, giveForeground: (w: number) => { calls.push(`give ${w}`); return given(); } } };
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
  const q = panel('/cmd', input.win);
  t.after(() => {
    q.stop();
    input.win.emit('closed');
    watchForeground(null);
  });
  q.start();
  q.takeKey();
  q.setInteractiveRegions([{ x: 0, y: 0, width: 380, height: 60, drag: false }], []);
  q.move(frame, false);
  input.calls.length = 0;
  q.releaseKey();
  // Hidden first: a visible window that turns unfocusable as it loses the foreground would hand it to the next window down.
  assert.deepEqual(input.calls, ['hide', `give ${0x1234}`]);
  input.calls.length = 0;
  assert.equal(watchForeground({ mac: {} }), false);
  input.win.emit('hide');
  assert.deepEqual(input.calls, []);
});

test('overlay: the collaboration bar lets go of the keyboard on Windows by giving the foreground back, blurring only when it cannot; on the Mac by blurring', (t) => {
  t.after(() => watchForeground(null));
  const calls: string[] = [];
  let given = true;
  const bar = { isDestroyed: () => false, getNativeWindowHandle: () => hwnd(0x99), blur: () => calls.push('blur') } as unknown as BrowserWindow;
  watchForeground(foregroundAddon(calls, () => given));
  releaseKeyWindow(bar);
  assert.deepEqual(calls, [`give ${0x99}`]);
  calls.length = 0;
  given = false;
  releaseKeyWindow(bar);
  assert.deepEqual(calls, [`give ${0x99}`, 'blur']);
  calls.length = 0;
  watchForeground({ mac: {} });
  releaseKeyWindow(bar);
  assert.deepEqual(calls, ['blur']);
});
