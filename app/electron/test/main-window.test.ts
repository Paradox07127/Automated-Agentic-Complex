// The main window (src/main/main-window.ts) on a fake window: a close hides it for good and a quit closes it; one made ahead
// is only shown at the first open, and one gone is made again; a page whose process ended loads again, a bounded number of
// times; hidden a while, it draws one empty frame.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { closesOnceGone, hideOnClose, mainWindowOpener, mainWindowSize, reloadOnceGone } from '../src/main/main-window.ts';
import { settle } from './wait.ts';

/** `close()` asks to close as the window's button does; the window is gone once `closed` was emitted. `crash()` ends its
 *  page's process; a load starts another. */
function fakeWindow(prepared = false) {
  const calls: string[] = [];
  let destroyed = false, minimized = false, crashed = false;
  const loading = () => {
    crashed = false;
    win.webContents.emit('did-start-loading');
  };
  const win = Object.assign(new EventEmitter(), {
    prepared,
    calls,
    /** Resolves the page's frame that waits, if one does. */
    frame: null as (() => void) | null,
    crash(reason = 'killed', exitCode = 9) {
      crashed = true;
      win.webContents.emit('render-process-gone', {}, { reason, exitCode });
    },
    webContents: Object.assign(new EventEmitter(), {
      url: 'http://127.0.0.1:1/main.html#/settings',
      isCrashed: () => crashed,
      getURL: () => win.webContents.url,
      reload() {
        calls.push('reload');
        loading();
      },
      loadURL(url: string) {
        calls.push(`load ${url}`);
        loading();
        return Promise.resolve();
      },
      executeJavaScript(code: string) {
        calls.push(code.includes('requestAnimationFrame') ? 'four frames' : code);
        return Promise.resolve();
      },
      capturePage(_rect: unknown, options: { stayHidden: boolean }) {
        calls.push(options.stayHidden ? 'frame hidden' : 'frame');
        return new Promise<void>((resolve) => { win.frame = resolve; });
      },
      setBackgroundThrottling(_allowed: boolean) {},
    }),
    setOpacity(opacity: number) { calls.push(`opacity ${opacity}`); },
    hide() {
      calls.push('hide');
      win.emit('hide');
    },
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

test('a close hides the main window and keeps it; while the app quits it closes', () => {
  let quitting = false;
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, () => quitting);
  win.close();
  assert.deepEqual(win.calls, ['hide']);
  assert.equal(win.isDestroyed(), false);
  quitting = true;
  win.close();
  assert.deepEqual(win.calls, ['hide', 'destroy']);
  assert.equal(win.isDestroyed(), true);
});

test('a main window whose page crashed while shown closes at its close, and the next open makes a new one', () => {
  const o = opener();
  o.prepare();
  const win = o.made[0]!;
  hideOnClose(win as unknown as BrowserWindow, closesOnceGone(win.webContents, () => false));
  win.webContents.emit('did-stop-loading');
  o.open(true);
  win.webContents.emit('render-process-gone');
  win.close();
  assert.deepEqual(win.calls, ['show', 'destroy']);
  o.open(true);
  assert.equal(o.made.length, 2);
});

const HOME = 'http://127.0.0.1:1/main.html';

test('a main window whose page process is gone loads the page again in place after the backoff\'s first delay, logged', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const win = fakeWindow(), lines: string[] = [];
  reloadOnceGone(win, HOME, (line) => lines.push(line));
  win.crash('killed', 9);
  assert.deepEqual(lines, ['page gone reason=killed exit=9: loading again in 1 s']);
  t.mock.timers.tick(999);
  assert.deepEqual(win.calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(win.calls, ['reload'], 'the same window, its route kept');
  assert.equal(win.isDestroyed(), false);
});

test('a page gone before it had an address loads the main page', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const win = fakeWindow();
  win.webContents.url = '';
  reloadOnceGone(win, HOME, () => {});
  win.crash();
  t.mock.timers.tick(1000);
  assert.deepEqual(win.calls, [`load ${HOME}`]);
});

test('a page gone 5 times within 300 s is not loaded again: its window closes and the next open makes a new one', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const o = opener(), lines: string[] = [];
  o.prepare();
  const win = o.made[0]!;
  reloadOnceGone(win, HOME, (line) => lines.push(line));
  win.webContents.emit('did-stop-loading');
  o.open(true);
  for (const wait of [1, 2, 4, 8]) {
    win.crash('crashed', 11);
    t.mock.timers.tick(wait * 1000);
  }
  assert.deepEqual(win.calls, ['show', 'reload', 'reload', 'reload', 'reload']);
  win.crash('crashed', 11);
  assert.deepEqual(win.calls.slice(5), ['destroy']);
  assert.equal(lines.at(-1), 'page gone reason=crashed exit=11: 5 times in 300 s, window closed');
  assert.equal(lines.length, 5);
  t.mock.timers.tick(60_000);
  assert.deepEqual(win.calls.slice(5), ['destroy'], 'not loaded again');
  o.open(true);
  assert.equal(o.made.length, 2);
});

test('an open of a main window whose page process is gone makes a new one', () => {
  const o = opener();
  o.prepare();
  const win = o.made[0]!;
  win.webContents.emit('did-stop-loading');
  o.open(true);
  win.crash();
  o.open(true);
  assert.deepEqual(win.calls, ['show', 'destroy']);
  assert.equal(o.made.length, 2);
  o.made[1]!.emit('ready-to-show');
  assert.deepEqual(o.made[1]!.calls, ['show']);
});

test('a clean exit of the page and a close of the window load nothing and log nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const win = fakeWindow(), lines: string[] = [];
  hideOnClose(win as unknown as BrowserWindow, closesOnceGone(win.webContents, () => false));
  reloadOnceGone(win, HOME, (line) => lines.push(line));
  win.close();
  win.crash('clean-exit', 0);
  t.mock.timers.tick(60_000);
  assert.deepEqual([win.calls, lines], [['hide'], []]);
  const closing = fakeWindow();
  reloadOnceGone(closing, HOME, () => {});
  closing.crash();
  closing.destroy();
  t.mock.timers.tick(60_000);
  assert.deepEqual(closing.calls, ['destroy'], 'a window closed while it waits loads nothing');
});

test('a main window whose page loaded again hides at its close again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const win = fakeWindow();
  hideOnClose(win as unknown as BrowserWindow, closesOnceGone(win.webContents, () => false));
  reloadOnceGone(win, HOME, () => {});
  win.crash();
  t.mock.timers.tick(1000);
  win.close();
  assert.deepEqual(win.calls, ['reload', 'hide']);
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

/** An opener whose window was shown once. */
function shown(t: { mock: { timers: { enable(o: { apis: ['setTimeout'] }): void } } }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const o = opener();
  o.prepare();
  const win = o.made[0]!;
  win.webContents.emit('did-stop-loading');
  o.open(true);
  win.calls.length = 0;
  return { o, win };
}

test('a main window that gave up its last frame is shown clear, and seen once its page has drawn', async (t) => {
  const { o, win } = shown(t);
  win.hide();
  t.mock.timers.tick(10_000);
  await settle();
  win.frame!();
  await settle();
  win.calls.length = 0;
  o.open(true);
  assert.deepEqual(win.calls, ['opacity 0', 'show', 'four frames']);
  await settle();
  assert.deepEqual(win.calls, ['opacity 0', 'show', 'four frames', 'frame'], 'clear until a frame drawn after the page\'s fourth');
  win.frame!();
  await settle();
  assert.deepEqual(win.calls, ['opacity 0', 'show', 'four frames', 'frame', 'opacity 1']);
  win.hide();
  o.open(true);
  assert.deepEqual(win.calls.slice(5), ['hide', 'show'], 'the next show is a plain one');
});

test('a page that draws no frame leaves the shown main window clear for 1 s at most', async (t) => {
  const { o, win } = shown(t);
  win.hide();
  t.mock.timers.tick(10_000);
  await settle();
  win.frame!();
  await settle();
  win.calls.length = 0;
  o.open(true);
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(win.calls, ['opacity 0', 'show', 'four frames', 'frame', 'opacity 1']);
});

test('a main window shown clear is unthrottled until its page has drawn, then throttled as before', async (t) => {
  const { o, win } = shown(t);
  win.hide();
  t.mock.timers.tick(10_000);
  await settle();
  win.frame!();
  await settle();
  const throttled: boolean[] = [];
  Object.assign(win.webContents, { setBackgroundThrottling(allowed: boolean) { throttled.push(allowed); } });
  o.open(false);
  assert.deepEqual(throttled, [false], 'an inactive window under others draws its frames');
  await settle();
  win.frame!();
  await settle();
  assert.deepEqual(throttled, [false, true]);
});

test('the main window keeps its size on a roomy work area and fits, its least size too, one smaller than that least size', () => {
  assert.deepEqual(mainWindowSize({ width: 1920, height: 1055 }), { width: 1385, height: 770, minWidth: 900, minHeight: 600 });
  assert.deepEqual(mainWindowSize({ width: 1280, height: 720 }), { width: 1280, height: 720, minWidth: 900, minHeight: 600 });
  // A 1366×768 laptop at 150 %: 1366/1.5 × (768/1.5 less a 32 px taskbar).
  assert.deepEqual(mainWindowSize({ width: 911, height: 480 }), { width: 911, height: 480, minWidth: 900, minHeight: 480 });
  assert.deepEqual(mainWindowSize({ width: 800, height: 450 }), { width: 800, height: 450, minWidth: 800, minHeight: 450 });
});
