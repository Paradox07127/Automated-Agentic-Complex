// The desktop panels' window group (src/main/desktop/group.ts) and its panels (src/main/desktop/panel.ts) on fake windows:
// the first window is made directly, each next one is opened by a window of the group whose page is up; a page's
// window.open is allowed only for the URL the group waits for, once; a crash of the shared page process makes the windows
// again; a hidden bubble keeps its window while she is on the desktop.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents, WindowOpenHandlerResponse } from 'electron';
import type { PanelKind } from '../src/common/desktop-layout.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { PanelGroup } from '../src/main/desktop/group.ts';
import { DesktopPanel } from '../src/main/desktop/panel.ts';
import { guardWebContents, type WebGuardPorts } from '../src/main/web-guard.ts';
import { settle } from './wait.ts';

type OpenHandler = (d: { url: string }) => WindowOpenHandlerResponse;
const url = (route: string) => `${ORIGIN}/stack.html#${route}`;
/** What Electron passes createWindow for the guest it made. */
const GUEST = { guest: true } as unknown as WebContents;
let ids = 0;

/** A window with the calls the group and the panels make: `scripts` gets each executeJavaScript, `loads` each loadURL. */
function fakeWindow(kind: PanelKind, options: BrowserWindowConstructorOptions) {
  const contents = Object.assign(new EventEmitter(), {
    id: ++ids, scripts: [] as string[], handler: null as OpenHandler | null,
    send() {}, isDestroyed: () => false, getURL: () => '',
    executeJavaScript(code: string) { contents.scripts.push(code); return Promise.resolve(); },
    setWindowOpenHandler(h: OpenHandler) { contents.handler = h; },
  });
  let destroyed = false;
  const win = Object.assign(new EventEmitter(), {
    kind, options, webContents: contents, loads: [] as string[], setFocusable() {}, hide() {}, setIgnoreMouseEvents() {},
    loadURL: async (u: string) => { win.loads.push(u); },
    isDestroyed: () => destroyed,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      win.emit('closed');
    },
  });
  return win;
}
type FakeWindow = ReturnType<typeof fakeWindow>;

function harness() {
  const made: FakeWindow[] = [];
  const group = new PanelGroup({
    options: () => ({ show: false, width: 100, height: 100, webPreferences: { preload: 'preload.js', sandbox: true } }),
    make: (kind, options) => {
      const w = fakeWindow(kind, options);
      made.push(w);
      return w as unknown as BrowserWindow;
    },
  });
  /** `win`'s page calls window.open(`u`) as Electron would: its open handler (the group's alone when no guard set one)
   *  answers, and an allowed open makes its window; `atReturn` runs as createWindow returns. */
  const land = (win: FakeWindow, u: string, atReturn: () => void = () => {}) => {
    const contents = win.webContents as unknown as WebContents;
    const handler = win.webContents.handler ?? (({ url: v }) => group.opens(contents, v) ?? { action: 'deny' });
    const r = handler({ url: u });
    if (r.action === 'allow') {
      const back = r.createWindow!({ show: true, width: 800, height: 600, webContents: GUEST } as BrowserWindowConstructorOptions);
      atReturn();
      assert.equal(back, made.at(-1)!.webContents);
    }
    return r;
  };
  /** `win`'s page runs the oldest script it was given: the window.open it holds lands. */
  const run = (win: FakeWindow, atReturn?: () => void) => {
    const code = win.webContents.scripts.shift()!;
    return land(win, JSON.parse(/window\.open\((.*)\)/.exec(code)![1]!) as string, atReturn);
  };
  const ready = (win: FakeWindow) => win.webContents.emit('dom-ready');
  /** The windows made directly, not opened by a page. */
  const direct = () => made.filter((w) => !('webContents' in w.options));
  return { group, made, land, run, ready, direct };
}

function guardPorts(opened: string[] = []): WebGuardPorts {
  return { origin: ORIGIN, openExternal: (u) => opened.push(u), popUpMenu() {}, uiLog: '/nonexistent/ui.log' };
}

test('with no window in the group the first is made directly and loads its page itself', () => {
  const h = harness();
  const took: [FakeWindow, boolean][] = [];
  h.group.request('bubble', url('/bubble'), (w, loading) => took.push([w as unknown as FakeWindow, loading]));
  assert.equal(h.made.length, 1);
  assert.deepEqual(took, [[h.made[0], false]]);
  assert.equal('webContents' in h.made[0]!.options, false);
});

test('a request while the first page is not up waits; at its dom-ready that page opens the next window in its process', () => {
  const h = harness();
  h.group.request('bubble', url('/bubble'), () => {});
  const took: [FakeWindow, boolean][] = [];
  h.group.request('chip', url('/chip'), (w, loading) => took.push([w as unknown as FakeWindow, loading]));
  assert.equal(h.made.length, 1);
  assert.deepEqual(h.made[0]!.webContents.scripts, []);
  h.ready(h.made[0]!);
  assert.equal(h.made[0]!.webContents.scripts.length, 1);
  const r = h.run(h.made[0]!);
  assert.equal(r.action, 'allow');
  assert.equal(r.outlivesOpener, true);
  const chip = h.made[1]!;
  assert.deepEqual(took, [[chip, true]]);
  assert.equal(chip.kind, 'chip');
  assert.equal((chip.options as { webContents?: unknown }).webContents, GUEST, 'made on the guest Electron passed');
  assert.deepEqual({ ...chip.options, webContents: undefined },
    { show: false, width: 100, height: 100, webPreferences: { preload: 'preload.js', sandbox: true }, webContents: undefined });
  assert.notEqual(chip.options.webPreferences, h.made[0]!.options.webPreferences, 'each window gets its own options');
  assert.deepEqual(r.overrideBrowserWindowOptions, h.made[0]!.options);
  assert.equal(h.direct().length, 1);
});

test("the page may open only the URL the group waits for, once; any other window.open is denied, an http link goes to the browser", () => {
  const h = harness();
  const opened: string[] = [];
  h.group.request('bubble', url('/bubble'), (w) => {
    const contents = w.webContents;
    guardWebContents(contents, 'stack', guardPorts(opened), (u) => h.group.opens(contents, u));
  });
  const bubble = h.made[0]!;
  h.ready(bubble);
  assert.deepEqual(h.land(bubble, url('/chip')), { action: 'deny' }, 'nothing waits');
  h.group.request('chip', url('/chip'), () => {});
  assert.deepEqual(h.land(bubble, url('/dock')), { action: 'deny' });
  assert.deepEqual(h.land(bubble, 'https://example.com/'), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.com/']);
  assert.equal(h.group.opens({} as WebContents, url('/chip')), null, 'not from another page');
  assert.equal(h.land(bubble, url('/chip')).action, 'allow');
  assert.deepEqual(h.land(bubble, url('/chip')), { action: 'deny' }, 'once');
  assert.equal(h.made.length, 2);
});

test('the opener closed: the next window whose page is up opens; an open it had not landed goes to that one; none left: made directly', () => {
  const h = harness();
  h.group.request('bubble', url('/bubble'), () => {});
  h.ready(h.made[0]!);
  h.group.request('chip', url('/chip'), () => {});
  h.run(h.made[0]!);
  h.ready(h.made[1]!);
  const took: FakeWindow[] = [];
  h.group.request('dock', url('/dock'), (w) => took.push(w as unknown as FakeWindow));
  assert.equal(h.made[0]!.webContents.scripts.length, 1, 'the first window opens');
  h.made[0]!.destroy();
  assert.equal(h.made[1]!.webContents.scripts.length, 1, 'the chip window opens it now');
  h.run(h.made[1]!);
  assert.equal(took[0]?.kind, 'dock');
  h.made[1]!.destroy();
  h.made[2]!.destroy();
  h.group.request('bubble', url('/bubble'), () => {});
  assert.equal(h.direct().length, 2);
  assert.equal(h.made.length, 4);
});

test("a waiting request is dropped by its cancel; one whose window.open is out has its window closed when it comes", async () => {
  const h = harness();
  h.group.request('bubble', url('/bubble'), () => {});
  let took = 0;
  const cancel = h.group.request('chip', url('/chip'), () => { took += 1; });
  cancel();
  h.ready(h.made[0]!);
  assert.deepEqual(h.made[0]!.webContents.scripts, []);
  const late = h.group.request('dock', url('/dock'), () => { took += 1; });
  late();
  assert.equal(h.run(h.made[0]!).action, 'allow');
  assert.equal(took, 0);
  await settle();
  assert.equal(h.made[1]!.isDestroyed(), true);
});

/** The bubble, chip and dock panels on one group, guarded; `registered` gets each page's WebContents id as it is registered. */
function panels(h: ReturnType<typeof harness>, hidden: () => boolean = () => false) {
  const registered: number[] = [];
  const panel = (kind: 'bubble' | 'chip' | 'dock') => new DesktopPanel({
    kind, route: `/${kind}`, url: url(`/${kind}`), aliveOn: 'window.onAnchor',
    makeWindow: (take) => h.group.request(kind, url(`/${kind}`), take), group: h.group, keep: () => !hidden(),
    toDip: (f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }), cursor: () => ({ x: 0, y: 0 }), mouse: () => ({ x: 0, y: 0 }),
    passAll: () => false, register: (contents) => registered.push(contents.id), unregister() {}, log() {}, guard: guardPorts(),
  });
  return { bubble: panel('bubble'), chip: panel('chip'), dock: panel('dock'), registered };
}

test('a panel registers the page of a window opened for it before createWindow returns, and does not load it again', (t) => {
  const h = harness();
  const p = panels(h);
  t.after(() => { p.bubble.stop(); p.chip.stop(); p.dock.stop(); });
  p.bubble.start();
  const bubble = h.made[0]!;
  assert.deepEqual(bubble.loads, [url('/bubble')]);
  assert.deepEqual(p.registered, [bubble.webContents.id]);
  p.chip.start();
  p.chip.start();
  assert.equal(p.chip.loaded, true, 'waiting for its window');
  p.dock.start();
  p.dock.stop();
  assert.equal(p.dock.loaded, false);
  h.ready(bubble);
  assert.equal(bubble.webContents.scripts.length, 1, 'one open for the chip, none for the stopped dock');
  let atReturn: number[] = [];
  h.run(bubble, () => { atReturn = [...p.registered]; });
  const chip = h.made[1]!;
  assert.deepEqual(atReturn, [bubble.webContents.id, chip.webContents.id]);
  assert.deepEqual(chip.loads, []);
  assert.deepEqual(bubble.webContents.scripts, []);
  assert.equal(chip.webContents.handler !== null, true, 'the guard is on the opened page too');
});

test("after the shared page process is gone each panel makes its window again; only the first is made directly", (t) => {
  const h = harness();
  const p = panels(h);
  t.after(() => { p.bubble.stop(); p.chip.stop(); p.dock.stop(); });
  p.bubble.start();
  h.ready(h.made[0]!);
  p.chip.start();
  h.run(h.made[0]!);
  p.dock.start();
  h.run(h.made[0]!);
  for (const w of h.made) h.ready(w);
  const before = h.made.length;
  for (const w of h.made.slice(0, 3)) w.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(h.made.slice(0, 3).every((w) => w.isDestroyed()), true);
  assert.deepEqual(h.made[1]!.webContents.scripts, [], 'dead siblings are never asked to window.open');
  assert.deepEqual(h.made[2]!.webContents.scripts, [], 'dead siblings are never asked to window.open');
  const again = () => h.made.slice(before);
  assert.deepEqual(again().map((w) => w.kind), ['bubble']);
  assert.deepEqual(again()[0]!.loads, [url('/bubble')]);
  h.ready(again()[0]!);
  h.run(again()[0]!);
  h.run(again()[0]!);
  assert.deepEqual(again().map((w) => w.kind), ['bubble', 'chip', 'dock']);
  assert.equal(h.direct().length, 2, 'the first window and the first after the crash');
});

test('a panel whose page process is gone more than 3 times in a minute is not made again, even when started, until that minute is over', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = harness();
  const p = panels(h);
  t.after(() => p.bubble.stop());
  p.bubble.start();
  for (let i = 0; i < 4; i += 1) h.made.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(h.made.length, 4);
  assert.equal(p.bubble.loaded, false);
  p.bubble.start();
  assert.equal(h.made.length, 4, 'a start within the minute makes no window');
  assert.equal(p.bubble.loaded, false);
  t.mock.timers.tick(60_000);
  p.bubble.start();
  assert.equal(h.made.length, 5, 'a start after the minute makes one');
  assert.equal(p.bubble.loaded, true);
});

test('a hidden bubble keeps its window while she is on the desktop, and lets it go 12 s after she hides', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  let hidden = false;
  const p = panels(h, () => hidden);
  t.after(() => p.bubble.stop());
  p.bubble.start();
  t.mock.timers.tick(12_001);
  t.mock.timers.tick(12_001);
  assert.equal(p.bubble.loaded, true);
  assert.equal(h.made[0]!.isDestroyed(), false);
  hidden = true;
  t.mock.timers.tick(12_001);
  assert.equal(p.bubble.loaded, false);
  assert.equal(h.made[0]!.isDestroyed(), true);
});
