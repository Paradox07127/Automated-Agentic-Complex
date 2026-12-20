// A page's guards (src/main/web-guard.ts, src/common/web-guard.ts): the navigation policy, the context menu and ui.log,
// over a fake WebContents and a temp log directory.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow, WebContents } from 'electron';
import { ORIGIN } from '../src/common/ui.ts';
import { type EditItem, navigationAllowed, WEB_LOG } from '../src/common/web-guard.ts';
import { DesktopPanel } from '../src/main/desktop/panel.ts';
import { guardWebContents, type WebGuardPorts } from '../src/main/web-guard.ts';

/** A WebContents with the events and calls the guard uses; `url` is its page. */
function fakeContents(url = `${ORIGIN}/main.html#/settings`) {
  let openHandler: ((d: { url: string }) => { action: string }) | null = null;
  const contents = Object.assign(new EventEmitter(), {
    id: 3, send() {}, isDestroyed: () => false, getURL: () => url,
    setWindowOpenHandler(h: (d: { url: string }) => { action: string }) { openHandler = h; },
  });
  return { contents, open: (u: string) => openHandler!({ url: u }) };
}

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  const opened: string[] = [], menus: EditItem[][] = [];
  const ports: WebGuardPorts = { origin: ORIGIN, openExternal: (u) => opened.push(u), popUpMenu: (_c, items) => menus.push(items),
    uiLog: join(dir, 'logs', 'ui.log'), recordError: () => {} };
  return { dir, opened, menus, ports, log: () => readFileSync(join(dir, 'logs', 'ui.log'), 'utf8'),
    done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Emits `will-frame-navigate`; true when the guard cancelled it. */
function navigate(contents: EventEmitter, url: string, isMainFrame = true): boolean {
  let prevented = false;
  contents.emit('will-frame-navigate', { url, isMainFrame, preventDefault: () => { prevented = true; } });
  return prevented;
}

test('navigation: the pages stay on the UI scheme; an http(s) link in the main frame goes to the system browser, nothing else does', () => {
  const h = harness();
  try {
    const { contents, open } = fakeContents();
    guardWebContents(contents as unknown as WebContents, 'main', h.ports);
    assert.equal(navigate(contents, `${ORIGIN}/stack.html#/bubble`), false);
    assert.equal(navigate(contents, 'https://example.com/a?b=1'), true);
    assert.equal(navigate(contents, 'http://example.com/'), true);
    assert.equal(navigate(contents, 'file:///etc/passwd'), true);
    assert.equal(navigate(contents, 'agentic-complex-ui://other/main.html'), true);
    // A frame inside the page is cancelled without opening anything (decidePolicyFor's targetFrame).
    assert.equal(navigate(contents, 'https://example.com/frame', false), true);
    assert.deepEqual(h.opened, ['https://example.com/a?b=1', 'http://example.com/']);
    // No page opens a window: an http(s) URL goes to the browser, the UI's own and the rest nowhere.
    assert.deepEqual(open('https://example.com/new'), { action: 'deny' });
    assert.deepEqual(open(`${ORIGIN}/main.html`), { action: 'deny' });
    assert.deepEqual(open('mailto:a@b.c'), { action: 'deny' });
    assert.deepEqual(h.opened.slice(2), ['https://example.com/new']);
    assert.equal(navigationAllowed(`${ORIGIN}/x`, ORIGIN), true);
    assert.equal(navigationAllowed('not a url', ORIGIN), false);
  } finally {
    h.done();
  }
});

test('ui.log moves to ui.log.1 once it has reached 1 MiB', () => {
  const h = harness();
  try {
    const { contents } = fakeContents();
    guardWebContents(contents as unknown as WebContents, 'stack', h.ports);
    contents.emit('console-message', { level: 'error', message: 'first', lineNumber: 1, sourceId: 's' });
    writeFileSync(h.ports.uiLog, 'x'.repeat(WEB_LOG.maxFileBytes));
    contents.emit('console-message', { level: 'error', message: 'second', lineNumber: 1, sourceId: 's' });
    assert.equal(readFileSync(`${h.ports.uiLog}.1`, 'utf8').length, WEB_LOG.maxFileBytes);
    assert.match(h.log(), /^[^\t]+\tstack\t#\/settings\tsecond\ts:1\n$/);
  } finally {
    h.done();
  }
});

test('a desktop panel guards its page when it is given the ports', (t) => {
  const h = harness();
  try {
    const { contents } = fakeContents(`${ORIGIN}/stack.html#/bubble`);
    const win = Object.assign(new EventEmitter(), { webContents: contents, setFocusable() {}, loadURL: async () => {}, isDestroyed: () => false, destroy() {} });
    const p = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: `${ORIGIN}/stack.html#/bubble`, aliveOn: 'window.onAnchor',
      makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
      cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => false, register() {}, unregister() {}, log() {},
      guard: h.ports });
    t.after(() => p.stop());
    p.start();
    assert.equal(navigate(contents, 'https://example.com/'), true);
    assert.deepEqual(h.opened, ['https://example.com/']);
    contents.emit('console-message', { level: 'error', message: 'oops', lineNumber: 3, sourceId: 'p.js' });
    assert.match(h.log(), /\tstack\t#\/bubble\toops\tp\.js:3\n$/);
    assert.equal(existsSync(`${h.ports.uiLog}.1`), false);
  } finally {
    h.done();
  }
});
