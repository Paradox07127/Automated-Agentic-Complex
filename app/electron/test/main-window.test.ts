// The main window (src/main/main-window.ts) on a fake window: a close hides it for good and a quit closes it; one made ahead
// is only shown at the first open, and one gone is made again.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { hideOnClose, mainWindowOpener } from '../src/main/main-window.ts';

/** `close()` asks to close as the window's button does; the window is gone once `closed` was emitted. */
function fakeWindow(prepared = false) {
  const calls: string[] = [];
  let destroyed = false, minimized = false;
  const win = Object.assign(new EventEmitter(), {
    prepared,
    calls,
    webContents: new EventEmitter(),
    hide() { calls.push('hide'); },
    show() {
      calls.push('show');
      win.emit('show');
    },
    showInactive() { calls.push('showInactive'); },
    restore() {
      minimized = false;
      calls.push('restore');
    },
    minimize() { minimized = true; },
    isMinimized: () => minimized,
    destroy() {
      destroyed = true;
      calls.push('destroy');
      win.emit('closed');
    },
    isDestroyed: () => destroyed,
    close() {
      let prevented = false;
      win.emit('close', { preventDefault: () => { prevented = true; } });
      if (!prevented) win.destroy();
    },
  });
  return win;
}
type FakeWindow = ReturnType<typeof fakeWindow>;

/** An opener over fake windows, kept as index.ts keeps the main window: forgotten at `closed`. */
function opener(firstActivates = true) {
  const made: FakeWindow[] = [];
  let current: FakeWindow | null = null;
  const o = mainWindowOpener(() => current, (prepared) => {
    const win = fakeWindow(prepared);
    win.on('closed', () => { current = null; });
    made.push(win);
    current = win;
    return win;
  }, firstActivates);
  return { ...o, made };
}

test('a closed main window hides and stays hidden however long, and the next open shows the same window', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, () => false);
  win.close();
  assert.deepEqual(win.calls, ['hide']);
  t.mock.timers.tick(24 * 3600_000);
  assert.deepEqual(win.calls, ['hide']);
  assert.equal(win.isDestroyed(), false);
  win.show();
  assert.deepEqual(win.calls, ['hide', 'show']);
});

test('while the app quits the main window closes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let quitting = false;
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, () => quitting);
  quitting = true;
  win.close();
  assert.deepEqual(win.calls, ['destroy']);
  assert.equal(win.isDestroyed(), true);
});

test('a main window made ahead stays hidden once its page has loaded, and the first open only shows it', () => {
  const o = opener();
  o.prepare();
  assert.equal(o.made.length, 1);
  const win = o.made[0]!;
  assert.equal(win.prepared, true, 'made ahead: it paints nothing while hidden');
  win.webContents.emit('did-stop-loading');
  assert.deepEqual(win.calls, []);
  o.prepare();
  assert.equal(o.made.length, 1, 'made once');
  o.open(true);
  assert.equal(o.made.length, 1, 'the open makes no window');
  assert.deepEqual(win.calls, ['show']);
});

test('an open while the page made ahead still loads shows it once loaded', () => {
  const o = opener();
  o.prepare();
  const win = o.made[0]!;
  o.open(false);
  assert.deepEqual(win.calls, []);
  win.webContents.emit('did-stop-loading');
  assert.deepEqual(win.calls, ['showInactive']);
  win.webContents.emit('did-stop-loading');
  assert.deepEqual(win.calls, ['showInactive'], 'shown once');
});

test('without a window made ahead the open makes one and shows it at ready-to-show; a test instance shows it first without the focus', () => {
  const o = opener(false);
  o.open(true);
  const win = o.made[0]!;
  assert.equal(win.prepared, false, 'made for an open: it paints while hidden, for its ready-to-show');
  assert.deepEqual(win.calls, []);
  win.emit('ready-to-show');
  assert.deepEqual(win.calls, ['showInactive']);
  win.minimize();
  o.open(true);
  assert.deepEqual(win.calls, ['showInactive', 'restore', 'show'], 'later opens take the front app');
  assert.equal(o.made.length, 1);
});

test('a main window gone (the system closed it, a fullscreen close) is made again at the next open', () => {
  const o = opener();
  o.prepare();
  o.made[0]!.webContents.emit('did-stop-loading');
  o.made[0]!.destroy();
  o.open(true);
  assert.equal(o.made.length, 2);
  const again = o.made[1]!;
  assert.equal(again.prepared, false);
  again.emit('ready-to-show');
  assert.deepEqual(again.calls, ['show']);
});
