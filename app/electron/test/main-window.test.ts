// The main window (src/main/main-window.ts) on a fake window: a close hides it for good and a quit closes it; one made ahead
// is only shown at the first open, and one gone is made again; hidden a while, it draws one empty frame.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { closesOnceGone, hideOnClose, mainWindowOpener } from '../src/main/main-window.ts';

/** `close()` asks to close as the window's button does; the window is gone once `closed` was emitted. */
function fakeWindow(prepared = false) {
  const calls: string[] = [];
  let destroyed = false, minimized = false;
  const win = Object.assign(new EventEmitter(), {
    prepared,
    calls,
    /** Resolves the page's frame that waits, if one does. */
    frame: null as (() => void) | null,
    webContents: Object.assign(new EventEmitter(), {
      executeJavaScript(code: string) {
        calls.push(code.includes('requestAnimationFrame') ? 'four frames' : code);
        return Promise.resolve();
      },
      capturePage(_rect: unknown, options: { stayHidden: boolean }) {
        calls.push(options.stayHidden ? 'frame hidden' : 'frame');
        return new Promise<void>((resolve) => { win.frame = resolve; });
      },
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

const DROP = `document.body.style.contentVisibility = 'hidden'`, RESTORE = `document.body.style.contentVisibility = ''`;
const settle = () => new Promise((resolve) => setImmediate(resolve));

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

test('a main window hidden for 10 s draws one frame without its content, unseen by its page, and takes the content back', async (t) => {
  const { win } = shown(t);
  win.hide();
  t.mock.timers.tick(9_999);
  assert.deepEqual(win.calls, ['hide']);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(win.calls, ['hide', DROP, 'frame hidden']);
  win.frame!();
  await settle();
  assert.deepEqual(win.calls, ['hide', DROP, 'frame hidden', RESTORE], 'the content is back, and not drawn while hidden');
});

test('a main window shown again within 10 s is left as it was', async (t) => {
  const { o, win } = shown(t);
  win.hide();
  t.mock.timers.tick(9_000);
  o.open(true);
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(win.calls, ['hide', 'show']);
});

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

test('an open while the empty frame is drawn shows the main window once its content is back', async (t) => {
  const { o, win } = shown(t);
  win.hide();
  t.mock.timers.tick(10_000);
  await settle();
  o.open(true);
  assert.deepEqual(win.calls, ['hide', DROP, 'frame hidden'], 'not shown without its content');
  win.frame!();
  await settle();
  assert.deepEqual(win.calls, ['hide', DROP, 'frame hidden', RESTORE, 'opacity 0', 'show', 'four frames', 'frame']);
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

test('a prepared or hidden main window enables background throttling and deduplicates repeated hides', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const throttled: boolean[] = [];
  let current: (FakeWindow & { webContents: FakeWindow['webContents'] & { setBackgroundThrottling(allowed: boolean): void } }) | null = null;
  const o = mainWindowOpener(() => current, (prepared) => {
    const base = fakeWindow(prepared);
    const win = Object.assign(base, {
      webContents: Object.assign(base.webContents, {
        setBackgroundThrottling(allowed: boolean) { throttled.push(allowed); },
      }),
    });
    win.on('closed', () => { current = null; });
    current = win;
    return win;
  }, true);
  o.prepare();
  assert.deepEqual(throttled, [true], 'prepared hidden window enables background throttling');
  current!.webContents.emit('did-stop-loading');
  o.open(true);
  current!.calls.length = 0;
  current!.hide();
  t.mock.timers.tick(5_000);
  current!.hide();
  assert.deepEqual(throttled, [true, true, true]);
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(current!.calls, ['hide', 'hide'], 'second hide reset the timer instead of leaking a duplicate');
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(current!.calls, ['hide', 'hide', DROP, 'frame hidden']);
  current!.frame!();
  await settle();
  // Another hide while already released does not run a redundant empty-frame pass.
  current!.hide();
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(current!.calls, ['hide', 'hide', DROP, 'frame hidden', RESTORE, 'hide']);
});
