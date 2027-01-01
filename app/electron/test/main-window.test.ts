// The main window (src/main/main-window.ts) on a fake window.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { BrowserWindow } from 'electron';
import { closesOnceGone, grownTo, hideOnClose, mainWindowOpener, mainWindowSize, openBounds, reloadOnceGone } from '../src/main/main-window.ts';
import { settle } from './wait.ts';

/** `calls` has what a user would see of it: shown, hidden, gone, its page loaded again or sent to a route. */
function fakeWindow(route: string) {
  const calls: string[] = [];
  let destroyed = false, crashed = false;
  const webContents = Object.assign(new EventEmitter(), {
    /** What the page answers when it is asked whether it is in use. */
    inUse: false,
    isCrashed: () => crashed, getURL: () => `app://ui/main.html#${win.route}`,
    reload() {
      crashed = false;
      calls.push('reload');
      webContents.emit('did-start-loading');
    },
    loadURL: async () => {}, executeJavaScript: async () => webContents.inUse,
  });
  const win = Object.assign(new EventEmitter(), {
    calls, webContents, route,
    crash() {
      crashed = true;
      webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 });
    },
    hide: () => { calls.push('hide'); }, show: () => { calls.push('show'); }, showInactive: () => { calls.push('show'); },
    restore() {}, isMinimized: () => false, isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      calls.push('gone');
      win.emit('closed');
    },
    close() {
      let kept = false;
      win.emit('close', { preventDefault: () => { kept = true; } });
      if (!kept) win.destroy();
    },
  });
  return win;
}

/** The opener as index.ts wires it, and its first window, shown. */
function shown(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const made: ReturnType<typeof fakeWindow>[] = [], app = { quitting: false };
  let current: ReturnType<typeof fakeWindow> | null = null;
  const o = mainWindowOpener({ current: () => current, make: (route) => {
    const win = current = fakeWindow(route);
    made.push(win);
    hideOnClose(win as unknown as BrowserWindow, closesOnceGone(win.webContents, () => app.quitting), () => o.closed());
    reloadOnceGone(win, 'main.html', () => {});
    win.on('closed', () => { current = null; });
    return win;
  }, go: (win, route) => { win.route = route; }, firstActivates: true });
  o.open(true, '/home');
  const win = made[0]!;
  assert.deepEqual(win.calls, [], 'not shown before its page has drawn');
  win.emit('ready-to-show');
  assert.deepEqual(win.calls.splice(0), ['show']);
  return { app, made, win, open: (route?: string) => o.open(true, route),
    tick: async (ms: number) => {
      t.mock.timers.tick(ms);
      await settle();
    } };
}

test('a close hides the main window and keeps its page; the quit closes it', (t) => {
  const { app, win } = shown(t);
  win.close();
  app.quitting = true;
  win.close();
  assert.deepEqual(win.calls, ['hide', 'gone']);
});

test('opened again within two minutes it is the same window; two minutes after its last close it is gone, and the next opens on the page it was on', async (t) => {
  const { made, win, open, tick } = shown(t);
  win.close();
  await tick(119_000);
  open('/character?import=used&pane=look');
  await tick(600_000);
  assert.deepEqual(win.calls.splice(0), ['hide', 'show']);
  win.close();
  await tick(119_000);
  assert.deepEqual(win.calls, ['hide']);
  await tick(1000);
  assert.deepEqual(win.calls, ['hide', 'gone']);
  open();
  assert.equal(made[1]!.route, '/character?pane=look');
  made[1]!.close();
  await tick(120_000);
  open('/chat');
  assert.equal(made[2]!.route, '/chat');
});

test('a closed window whose page holds unsent text stays until the page has none', async (t) => {
  const { win, open, tick } = shown(t);
  win.webContents.inUse = true;
  win.close();
  await tick(600_000);
  open();
  win.close();
  win.webContents.inUse = false;
  await tick(119_000);
  assert.deepEqual(win.calls, ['hide', 'show', 'hide']);
  await tick(1000);
  assert.equal(win.calls.at(-1), 'gone');
});

test('a page whose process ended loads again in place; one that keeps ending, or was closed meanwhile, gives way to a new window', async (t) => {
  const { made, win, open, tick } = shown(t);
  win.crash();
  await tick(1000);
  assert.deepEqual(win.calls.splice(0), ['reload']);
  for (const seconds of [2, 4, 8, 60]) {
    win.crash();
    await tick(seconds * 1000);
  }
  assert.deepEqual(win.calls, ['reload', 'reload', 'reload', 'gone']);
  open();
  made[1]!.crash();
  made[1]!.close();
  open();
  assert.equal(made.length, 3);
});

test('a page that loads again before its turn is left alone', async (t) => {
  const { win, tick } = shown(t);
  win.crash();
  win.webContents.reload();
  await tick(1000);
  assert.deepEqual(win.calls, ['reload']);
});

test('the main window keeps its size on a roomy screen and fits a small one, its least size too', () => {
  assert.deepEqual(mainWindowSize({ width: 1920, height: 1055 }, 1), mainWindowSize({ width: 3840, height: 2100 }, 1));
  assert.deepEqual(mainWindowSize({ width: 800, height: 450 }, 1), { width: 800, height: 450, minWidth: 800, minHeight: 450 });
});

test('at a larger interface scale the least window keeps the page as large as at 100 %, a small screen allowing; a smaller scale changes nothing', () => {
  const roomy = { width: 1920, height: 1055 }, least = (zoom: number, area = roomy) => {
    const { minWidth, minHeight } = mainWindowSize(area, zoom);
    return [minWidth, minHeight];
  };
  assert.deepEqual([least(1), least(1.13), least(1.25), least(0.9)], [[900, 600], [1017, 678], [1125, 750], [900, 600]]);
  assert.deepEqual(least(1.25, { width: 1280, height: 672 }), [1125, 672]);
});

test('an open window under its least size grows to it and stays on its screen; one large enough stays as it is', () => {
  const area = { x: 0, y: 25, width: 1440, height: 800 }, size = mainWindowSize(area, 1.25);
  assert.deepEqual(grownTo({ x: 100, y: 60, width: 900, height: 600 }, size, area), { x: 100, y: 60, width: 1125, height: 750 });
  assert.deepEqual(grownTo({ x: 540, y: 225, width: 900, height: 600 }, size, area), { x: 315, y: 75, width: 1125, height: 750 });
  assert.deepEqual(grownTo({ x: 900, y: 60, width: 1200, height: 600 }, size, area), { x: 900, y: 60, width: 1200, height: 750 }, 'the way it does not grow');
  assert.equal(grownTo({ x: 900, y: 500, width: 1125, height: 750 }, size, area), null);
});

test('the main window opens on the display it is asked for on: at its last place there, else in the middle', () => {
  const area = { x: -1920, y: 25, width: 1920, height: 1055 }, size = { width: 1385, height: 770 };
  assert.deepEqual(openBounds(null, size, area), { x: -1652, y: 168, width: 1385, height: 770 });
  const there = { x: -1800, y: 80, width: 1000, height: 700 };
  assert.deepEqual(openBounds(there, size, area), there);
  assert.deepEqual(openBounds({ x: -1900, y: 80, width: 1400, height: 900 }, size, { ...area, width: 1024, height: 700 }), { x: -1920, y: 25, width: 1024, height: 700 },
    'a display that is smaller now');
  assert.deepEqual(openBounds({ x: 200, y: 80, width: 1000, height: 700 }, size, area), { x: -1460, y: 203, width: 1000, height: 700 });
  assert.deepEqual(openBounds({ x: 200, y: 80, width: 2400, height: 1300 }, size, area), area);
});
