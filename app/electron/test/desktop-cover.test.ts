// The bubble and chip behind the windows she is drawn behind (src/main/desktop/panel.ts `covers`): the page is cut out
// where those windows lie over its window, and a click there reaches the window, not the panel.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import type { Rect } from '../src/common/placement.ts';
import { DesktopPanel } from '../src/main/desktop/panel.ts';

const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

/** A panel window whose page records the CSS inserted into it and removed from it, and its click-through. */
function coveredPanel(covers: () => Rect[], cursor: { x: number; y: number }) {
  const css = new Map<string, string>();
  let next = 0;
  const contents = Object.assign(new EventEmitter(), { id: 3, send() {}, isDestroyed: () => false,
    insertCSS: async (text: string) => { const key = `k${++next}`; css.set(key, text); return key; },
    removeInsertedCSS: async (key: string) => { css.delete(key); } });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const ignored: boolean[] = [];
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, setFocusable() {}, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false,
    isFocused: () => false, showInactive() {}, hide() {}, setIgnoreMouseEvents(ignore: boolean) { ignored.push(ignore); }, focus() {}, destroy() {},
    setBounds(b: typeof bounds) { bounds = b; },
  });
  const panel = new DesktopPanel({ kind: 'bubble', route: '/bubble', url: 'app://x', aliveOn: 'window.onAnchor',
    makeWindow: (take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
    cursor: () => cursor, mouse: () => cursor, passAll: () => false, register() {}, unregister() {}, log() {}, covers });
  return { panel, css, ignored };
}

test('a window she is drawn behind cuts the bubble out where it lies over the bubble, and clicks there pass through', async () => {
  let covers: Rect[] = [];
  const cursor = { x: 250, y: 250 };
  const { panel, css, ignored } = coveredPanel(() => covers, cursor);
  panel.start();
  panel.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: false }], []);
  panel.move(r(200, 200, 300, 200), false);
  await new Promise((done) => setImmediate(done));
  assert.equal(css.size, 0, 'nothing covers her: the page is whole');
  assert.equal(ignored.at(-1), false, 'the pointer is on the card');
  // A window over her left side reaches 100 pt into the bubble from its left edge.
  covers = [r(0, 150, 300, 600)];
  panel.tick();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual([...css.values()], ["html { clip-path: path(evenodd, 'M0 0H99999V99999H0ZM0 0h100v200h-100Z') !important; }"]);
  assert.equal(ignored.at(-1), true, 'under the window the click goes to the window');
  // A second window overlapping the first stays cut out where both lie.
  covers = [r(0, 150, 300, 600), r(250, 300, 300, 600)];
  panel.tick();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual([...css.values()],
    ["html { clip-path: path(evenodd, 'M0 0H99999V99999H0ZM0 0h100v100h-100ZM0 100h300v100h-300Z') !important; }"]);
  // She comes in front: the cut goes.
  covers = [];
  panel.tick();
  await new Promise((done) => setImmediate(done));
  assert.equal(css.size, 0);
  assert.equal(ignored.at(-1), false);
  panel.stop();
});
