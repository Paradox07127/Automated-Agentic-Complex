// The panel window: its drag regions, its click-through, and the file its dragged place is kept in.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import type { Rect } from '../src/common/placement.ts';
import { OffsetFile } from '../src/main/desktop/offsets.ts';
import { DesktopPanel, type PanelOptions } from '../src/main/desktop/panel.ts';

const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
/** A BrowserWindow with the calls DesktopPanel makes, and its contents' `before-mouse-event`; `sent`, the input events
 *  sent to the page, each with whether its own `before-mouse-event` was prevented. */
function fakeWindow() {
  const emitter = new EventEmitter();
  const sent: Record<string, unknown>[] = [];
  const contents = Object.assign(emitter, { id: 7, send() {}, isDestroyed: () => false, setWindowOpenHandler() {},
    // Electron emits `before-mouse-event` for a sent mouse event before sendInputEvent returns.
    sendInputEvent(input: Record<string, unknown>) {
      let prevented = false;
      emitter.emit('before-mouse-event', { preventDefault: () => { prevented = true; } }, input);
      sent.push({ ...input, prevented });
    } });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const setBounds: { x: number; y: number; width: number; height: number }[] = [];
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, setFocusable() {}, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false,
    isFocused: () => false, showInactive() {}, hide() {}, setIgnoreMouseEvents(_ignore: boolean) {}, setOpacity() {}, focus() {}, destroy() {},
    setBounds(b: typeof bounds) { bounds = b; setBounds.push(b); },
  });
  return { win, contents, setBounds, sent };
}

const panelOn = (win: ReturnType<typeof fakeWindow>['win'], o: Partial<PanelOptions>) => new DesktopPanel({ kind: 'bubble', url: 'app://x',
  group: { request: (_kind, _url, take) => { take(win as unknown as BrowserWindow, false); return () => {}; }, opens: () => null }, toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }),
  cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }), passAll: () => false, appHidden: () => false, register() {}, unregister() {}, log() {},
  guard: { origin: 'app://x', openExternal() {}, popUpMenu() {}, uiLog: '/nonexistent/ui.log', recordError() {} }, ...o });

test('the page of a panel cannot navigate away', () => {
  const { win, contents } = fakeWindow(), p = panelOn(win, {});
  let prevented = false;
  p.start();
  contents.emit('will-frame-navigate', { url: 'https://example.com/', isMainFrame: true, preventDefault: () => { prevented = true; } });
  p.stop();
  assert.equal(prevented, true);
});

test('the panel window: a press in a drag region that travels 4 pt or less reaches the page as a click there; past that it drags', () => {
  const { win, contents, setBounds, sent } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  const p = panelOn(win, { mouse: () => mouse });
  const moved: Rect[] = [];
  let resets = 0;
  p.onUserMoved = (f) => moved.push(f);
  p.onResetOffset = () => { resets += 1; };
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: true }], []);
  p.move(r(400, 600, 300, 200), 'set');
  const placed = setBounds.length;
  const event = (type: string, x: number, y: number, clickCount = 1, button = 'left') => {
    let prevented = false;
    contents.emit('before-mouse-event', { preventDefault: () => { prevented = true; } }, { type, button, x, y, clickCount });
    return prevented;
  };
  assert.equal(event('mouseDown', 120, 40), true);
  assert.equal(event('mouseUp', 120, 40, 1, 'right'), false);
  assert.equal(sent.length, 0, 'another button cannot complete the pending click');
  mouse = { x: 503, y: 500 };
  event('mouseMove', 123, 40);
  assert.equal(p.isDragging, false);
  assert.equal(event('mouseUp', 123, 40), true);
  assert.deepEqual(sent, [{ type: 'mouseDown', x: 120, y: 40, button: 'left', clickCount: 1, prevented: false },
    { type: 'mouseUp', x: 120, y: 40, button: 'left', clickCount: 1, prevented: false }]);
  assert.equal(setBounds.length, placed);
  assert.deepEqual(moved, []);
  mouse = { x: 500, y: 500 };
  event('mouseDown', 120, 40);
  mouse = { x: 510, y: 500 };
  assert.equal(event('mouseMove', 130, 40), true);
  assert.equal(p.isDragging, true);
  assert.deepEqual(setBounds.at(-1), { x: 410, y: 600, width: 300, height: 200 });
  assert.equal(event('mouseUp', 130, 40), true);
  assert.deepEqual(moved, [r(410, 600, 300, 200)]);
  assert.equal(sent.length, 2, 'a drag is no click');
  assert.equal(event('mouseDown', 130, 40, 2), true);
  assert.equal(resets, 1);
  assert.equal(sent.length, 2);
  p.stop();
});

test('the panel window: a press or a drag whose release went elsewhere ends at the next move without the button, or with the window', () => {
  const { win, contents, sent } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  const p = panelOn(win, { mouse: () => mouse }), moved: Rect[] = [];
  p.onUserMoved = (f) => moved.push(f);
  const event = (type: string, x: number, modifiers: string[] = []) => contents.emit('before-mouse-event', { preventDefault() {} }, { type, button: 'left', x, y: 40, clickCount: 1, modifiers });
  const show = () => {
    p.start();
    p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: true }], []);
    p.move(r(400, 600, 300, 200), 'set');
  };
  show();
  event('mouseDown', 120);
  mouse = { x: 510, y: 500 };
  event('mouseMove', 130, ['leftbuttondown']);
  assert.equal(p.isDragging, true);
  event('mouseMove', 130);
  assert.equal(p.isDragging, false);
  assert.deepEqual(moved, [r(410, 600, 300, 200)]);
  event('mouseDown', 130);
  p.stop();
  show();
  event('mouseUp', 130);
  assert.deepEqual(sent, [], 'a press on the window before is no click on this one');
  p.stop();
});

test('the panel window: on a scaled display a drag starts after the same way as on any other', () => {
  const { win, contents } = fakeWindow();
  let mouse = { x: 500, y: 500 };
  const p = panelOn(win, { mouse: () => mouse, toDip: (f) => ({ x: f.x / 2, y: f.y / 2, width: f.w / 2, height: f.h / 2 }) });
  const event = (type: string) => contents.emit('before-mouse-event', { preventDefault() {} }, { type, button: 'left', x: 20, y: 20, clickCount: 1 });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: true }], []);
  p.move(r(400, 600, 600, 400), 'set');
  event('mouseDown');
  mouse = { x: 507, y: 500 };
  event('mouseMove');
  assert.equal(p.isDragging, false);
  mouse = { x: 509, y: 500 };
  event('mouseMove');
  assert.equal(p.isDragging, true);
  p.stop();
});

test('the panel window: a new place during a glide is where the glide ends, without a jump', async () => {
  const { win, setBounds } = fakeWindow();
  const p = panelOn(win, { cursor: () => ({ x: 5000, y: 5000 }), mouse: () => ({ x: 5000, y: 5000 }) });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(1000, 0, 100, 100), 'set');
  p.move(r(800, 0, 100, 100), 'glide');
  while (setBounds.at(-1)!.x === 1000) await new Promise((done) => setTimeout(done, 1));
  const from = setBounds.at(-1)!.x;
  p.move(r(790, 0, 100, 100), 'set');
  assert.ok(setBounds.at(-1)!.x > from - 60, `it jumped from ${from} to ${setBounds.at(-1)!.x}`);
  await new Promise((done) => setTimeout(done, 300));
  p.stop();
  assert.equal(setBounds.at(-1)!.x, 790);
});

test('the panel window: a long way is gone out of sight, to where it is wanted by then', async () => {
  const { win, contents, setBounds } = fakeWindow(), seen: string[] = [];
  Object.assign(contents, { insertCSS: async (text: string) => { seen.push(`${text} at ${setBounds.at(-1)!.x}`); return 'k'; },
    removeInsertedCSS: async () => { seen.push(`in at ${setBounds.at(-1)!.x}`); } });
  const p = panelOn(win, { cursor: () => ({ x: 5000, y: 5000 }), mouse: () => ({ x: 5000, y: 5000 }) });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(1000, 0, 100, 100), 'set');
  const placed = setBounds.length;
  p.move(r(100, 0, 100, 100), 'fade');
  p.move(r(90, 0, 100, 100), 'set');
  assert.equal(setBounds.length, placed, 'it goes once it is out');
  await new Promise((done) => setTimeout(done, 200));
  p.move(r(80, 0, 100, 100), 'set');
  p.stop();
  assert.deepEqual(setBounds.slice(placed).map((b) => b.x), [90, 80]);
  assert.deepEqual(seen, ['html { opacity: 0 !important; } at 1000', 'in at 90']);
});

test('the panel window: a click where it fades out goes to the window behind, and it moves only once it is out', async () => {
  const { win, contents, setBounds } = fakeWindow(), ignored: boolean[] = [];
  win.setIgnoreMouseEvents = (ignore: boolean) => { ignored.push(ignore); };
  let out = (_key: string) => {};
  Object.assign(contents, { insertCSS: () => new Promise<string>((done) => { out = done; }), removeInsertedCSS: async () => {} });
  let cursor = { x: 1050, y: 50 };
  const p = panelOn(win, { cursor: () => cursor });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 100, height: 100, drag: false }], []);
  p.move(r(1000, 0, 100, 100), 'set');
  assert.equal(ignored.at(-1), false);
  const placed = setBounds.length;
  p.move(r(100, 0, 100, 100), 'fade');
  assert.equal(ignored.at(-1), true);
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(setBounds.length, placed, 'its page still draws');
  out('k');
  cursor = { x: 150, y: 50 };
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual([setBounds.at(-1)!.x, ignored.at(-1)], [100, false]);
  p.stop();
});

test('the panel window: a pointer that moves onto a region takes the next click at once, and one that moves off gives it back, before any tick', () => {
  const { win, contents } = fakeWindow();
  const ignored: boolean[] = [];
  win.setIgnoreMouseEvents = (ignore: boolean) => { ignored.push(ignore); };
  let cursor = { x: 0, y: 0 };
  const p = panelOn(win, { cursor: () => cursor });
  p.start();
  p.setInteractiveRegions([{ x: 10, y: 10, width: 200, height: 100, drag: false }], []);
  p.move(r(100, 100, 300, 200), 'set');
  const moveTo = (x: number, y: number) => {
    cursor = { x: 100 + x, y: 100 + y };
    contents.emit('before-mouse-event', { preventDefault() {} }, { type: 'mouseMove', x, y });
  };
  moveTo(5, 5);
  assert.deepEqual(ignored, [true]);
  moveTo(20, 20);
  assert.deepEqual(ignored, [true, false]);
  moveTo(250, 20);
  assert.deepEqual(ignored, [true, false, true]);
  p.stop();
});

test('the panel window: while click-through-all is on the pointer over a region clicks through too', () => {
  const { win } = fakeWindow();
  const ignored: boolean[] = [];
  win.setIgnoreMouseEvents = (ignore: boolean) => { ignored.push(ignore); };
  let passAll = false;
  const p = panelOn(win, { cursor: () => ({ x: 150, y: 150 }), passAll: () => passAll });
  p.start();
  p.setInteractiveRegions([{ x: 10, y: 10, width: 200, height: 100, drag: false }], []);
  p.move(r(100, 100, 300, 200), 'set');
  assert.deepEqual(ignored, [true, false], 'the pointer is over the region');
  passAll = true;
  p.tick();
  assert.deepEqual(ignored, [true, false, true]);
  passAll = false;
  p.tick();
  assert.deepEqual(ignored, [true, false, true, false]);
  // Moving/resizing the interactive region while keeping the same count must still update ignoreMouseEvents.
  p.setInteractiveRegions([{ x: 300, y: 10, width: 100, height: 100, drag: false }], []);
  p.tick();
  assert.deepEqual(ignored, [true, false, true, false, true]);
});

test('a window she is drawn behind cuts the bubble out where it lies over the bubble, and clicks there pass through', async () => {
  const { win, contents } = fakeWindow();
  const css = new Map<string, string>(), ignored: boolean[] = [];
  let next = 0, covers: Rect[] = [];
  Object.assign(contents, { insertCSS: async (text: string) => { css.set(`k${++next}`, text); return `k${next}`; },
    removeInsertedCSS: async (key: string) => { css.delete(key); } });
  win.setIgnoreMouseEvents = (ignore: boolean) => { ignored.push(ignore); };
  const p = panelOn(win, { cursor: () => ({ x: 250, y: 250 }), covers: () => covers });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: false }], []);
  p.move(r(200, 200, 300, 200), 'set');
  const under = async (rects: Rect[]) => {
    covers = rects;
    p.tick();
    await new Promise((done) => setImmediate(done));
    return [[...css.values()], ignored.at(-1)];
  };
  assert.deepEqual(await under([]), [[], false]);
  // Two overlapping windows stay cut out where both lie.
  assert.deepEqual(await under([r(0, 150, 300, 600), r(250, 300, 300, 600)]),
    [["html { clip-path: path(evenodd, 'M0 0H99999V99999H0ZM0 0h100v100h-100ZM0 100h300v100h-300Z') !important; }"], true]);
  assert.equal(p.takes({ x: 250, y: 250 }), false);
  assert.deepEqual(await under([]), [[], false], 'she comes in front: the cut goes');
  assert.equal(p.takes({ x: 250, y: 250 }), true);
  p.stop();
});

test('OffsetFile moves a file that does not parse as an object to <name>.unreadable once, and the next set writes a valid one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offsets-'));
  try {
    const file = join(dir, 'offsets.json'), lines: string[] = [];
    writeFileSync(file, '{"desktopPanelOffset.v3.dock":');
    writeFileSync(`${file}.unreadable`, 'older');
    const store = new OffsetFile(file, (l) => lines.push(l));
    assert.equal(store.get('dock'), null);
    assert.equal(store.get('bubble'), null);
    assert.equal(readFileSync(`${file}.unreadable`, 'utf8'), '{"desktopPanelOffset.v3.dock":');
    assert.deepEqual(lines, [`DESKTOP offsets_unreadable moved ${file} to ${file}.unreadable`]);
    store.set('bubble', { side: 'right', gap: 12, along: -4 });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { 'desktopPanelOffset.v3.bubble': { side: 'right', gap: 12, along: -4 } });
    assert.deepEqual(store.get('bubble'), { side: 'right', gap: 12, along: -4 });
    assert.equal(lines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the blur under the page leaves out a window she is drawn behind, and goes with the page', () => {
  const { win, contents } = fakeWindow(), drawn: unknown[] = [];
  Object.assign(contents, { insertCSS: async () => 'k', removeInsertedCSS: async () => {} });
  let covers: Rect[] = [];
  const p = panelOn(win, { covers: () => covers, blur: (_win, blur, holes) => { drawn.push(blur && holes); } });
  p.start();
  p.setInteractiveRegions([{ x: 0, y: 0, width: 300, height: 200, drag: false }], []);
  p.move(r(200, 200, 300, 200), 'set');
  const box = { x: 0, y: 50, width: 300, height: 150 };
  p.setBlur({ ...box, alpha: 1, clip: { ...box, radius: 0 } });
  covers = [r(0, 150, 300, 200)];
  p.tick();
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  assert.deepEqual(drawn, [[], [{ x: 0, y: 0, width: 100, height: 150 }], null]);
  p.stop();
});
