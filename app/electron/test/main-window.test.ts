// The main window (src/main/main-window.ts) on a fake window.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { BrowserWindow } from 'electron';
import { closesOnceGone, hideOnClose, mainWindowOpener, mainWindowSize, reloadOnceGone } from '../src/main/main-window.ts';
import { settle } from './wait.ts';

/** `calls` has what a user would see of it: shown, hidden, clear, gone, its page loaded again. */
function fakeWindow() {
  const calls: string[] = [];
  let destroyed = false, crashed = false;
  const webContents = Object.assign(new EventEmitter(), {
    /** Resolves the page's frame that waits, if one does. */
    frame: () => {},
    isCrashed: () => crashed, getURL: () => 'main.html#/settings',
    reload() {
      crashed = false;
      calls.push('reload');
      webContents.emit('did-start-loading');
    },
    loadURL: async () => {}, executeJavaScript: async () => {}, setBackgroundThrottling() {},
    capturePage: () => new Promise<void>((resolve) => { webContents.frame = resolve; }),
  });
  const win = Object.assign(new EventEmitter(), {
    calls, webContents,
    crash() {
      crashed = true;
      webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 });
    },
    setOpacity: (opacity: number) => { calls.push(`opacity ${opacity}`); },
    hide() {
      calls.push('hide');
      win.emit('hide');
    },
    show: () => { calls.push('show'); }, showInactive: () => { calls.push('show'); },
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

/** A shown window as index.ts wires it. */
function shown(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const made: ReturnType<typeof fakeWindow>[] = [], app = { quitting: false };
  let current: ReturnType<typeof fakeWindow> | null = null;
  const o = mainWindowOpener(() => current, () => {
    const win = current = fakeWindow();
    made.push(win);
    hideOnClose(win as unknown as BrowserWindow, closesOnceGone(win.webContents, () => app.quitting));
    reloadOnceGone(win, 'main.html', () => {});
    win.on('closed', () => { current = null; });
    return win;
  }, true);
  o.prepare();
  const win = made[0]!;
  o.open(true);
  assert.deepEqual(win.calls, [], 'not shown before its page has loaded');
  win.webContents.emit('did-stop-loading');
  assert.deepEqual(win.calls.splice(0), ['show']);
  return { app, made, win, open: () => o.open(true), tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('a close hides the main window and keeps its page; the quit closes it', (t) => {
  const { app, win } = shown(t);
  win.close();
  app.quitting = true;
  win.close();
  assert.deepEqual(win.calls, ['hide', 'gone']);
});

test('a page whose process ended loads again in place; one that keeps ending, or was closed meanwhile, gives way to a new window', (t) => {
  const { made, win, open, tick } = shown(t);
  win.crash();
  tick(1000);
  assert.deepEqual(win.calls.splice(0), ['reload']);
  for (const seconds of [2, 4, 8, 60]) {
    win.crash();
    tick(seconds * 1000);
  }
  assert.deepEqual(win.calls, ['reload', 'reload', 'reload', 'gone']);
  open();
  made[1]!.crash();
  made[1]!.close();
  open();
  assert.equal(made.length, 3);
});

test('a window long hidden stays clear until its page has drawn, for 1 s at most', async (t) => {
  const { win, open, tick } = shown(t);
  for (const draws of [true, false]) {
    win.hide();
    tick(10_000);
    await settle();
    win.webContents.frame();
    await settle();
    win.calls.length = 0;
    open();
    await settle();
    assert.deepEqual(win.calls, ['opacity 0', 'show']);
    if (draws) win.webContents.frame();
    else tick(1000);
    await settle();
    assert.deepEqual(win.calls, ['opacity 0', 'show', 'opacity 1']);
  }
});

test('the main window keeps its size on a roomy screen and fits a small one, its least size too', () => {
  assert.deepEqual(mainWindowSize({ width: 1920, height: 1055 }), mainWindowSize({ width: 3840, height: 2100 }));
  assert.deepEqual(mainWindowSize({ width: 800, height: 450 }), { width: 800, height: 450, minWidth: 800, minHeight: 450 });
});
