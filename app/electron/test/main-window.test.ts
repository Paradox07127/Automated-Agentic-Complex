// The main window's close (src/main/main-window.ts) on a fake window: it hides, the next open shows the same window, hidden
// 10 minutes it is destroyed, and a quit closes it.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { HIDDEN_LIFE_MS, hideOnClose } from '../src/main/main-window.ts';

/** `close()` asks to close as the window's button does; the window is gone once `closed` was emitted. */
function fakeWindow() {
  const calls: string[] = [];
  let destroyed = false;
  const win = Object.assign(new EventEmitter(), {
    calls,
    hide() { calls.push('hide'); },
    show() {
      calls.push('show');
      win.emit('show');
    },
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

test('a closed main window hides, and the next open shows the same window', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, () => false);
  win.close();
  assert.deepEqual(win.calls, ['hide']);
  t.mock.timers.tick(HIDDEN_LIFE_MS - 1);
  win.show();
  t.mock.timers.tick(HIDDEN_LIFE_MS);
  assert.deepEqual(win.calls, ['hide', 'show'], 'shown again before its time, it stays');
  assert.equal(win.isDestroyed(), false);
});

test('a main window hidden 10 minutes is destroyed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, () => false);
  win.close();
  t.mock.timers.tick(HIDDEN_LIFE_MS);
  assert.deepEqual(win.calls, ['hide', 'destroy']);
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
