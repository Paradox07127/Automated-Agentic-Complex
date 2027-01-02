import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle, WindowOpenHandlerResponse } from 'electron';
import type { Handler } from '../src/common/bridge.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import { PageSession } from '../src/common/page.ts';
import type { EventSource, StreamEvent } from '../src/common/page.ts';
import type { Rect } from '../src/common/placement.ts';
import { CHIP_PANEL } from '../../../protocol/ui-bridge/desktop.mts';
import { MouseDowns } from '../src/main/attention/mouse-downs.ts';
import { DesktopAssembly, type DesktopOptions } from '../src/main/desktop/assembly.ts';
import { PanelGroup } from '../src/main/desktop/group.ts';
import { ok } from './fake-helper.ts';
import { settle } from './wait.ts';

/** `shown` gets `show <route>` at each showInactive, `hide <route>` at each hide and `focus <route>` at each focus, `moved` each setBounds. */
function fakeWindow(route: string, id: number, shown: (route: string) => void, moved: (route: string, b: Rectangle) => void) {
  const contents = Object.assign(new EventEmitter(), { id, send() {}, isDestroyed: () => false, setWindowOpenHandler() {}, focus() {},
    insertCSS: async () => '', removeInsertedCSS: async () => {} });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const events = new EventEmitter();
  return Object.assign(events, {
    webContents: contents, setFocusable() {}, loadURL: async () => {}, getBounds: () => bounds, isDestroyed: () => false,
    isFocused: () => false, showInactive() { shown(`show ${route}`); }, hide() { shown(`hide ${route}`); }, setIgnoreMouseEvents() {}, setOpacity() {}, focus() { shown(`focus ${route}`); },
    destroy() { events.emit('closed'); },
    setBounds(b: typeof bounds) { bounds = b; moved(route, b); },
  });
}

/** An assembly on fake windows until `done`, with config.json in a temporary support dir. */
function setup(o: { mouseDowns?: DesktopOptions['mouseDowns']; buttonsDown?: () => boolean; request?: AgentdApi['text']; feed?: EventSource; makeWindow?: (kind: string) => void;
  unread?: DesktopOptions['unread']; state?: () => Record<string, unknown>; hidden?: () => boolean; lookTarget?: DesktopOptions['lookTarget']; systemPaused?: () => boolean; idleSeconds?: () => number; hover?: DesktopOptions['hover']; reserved?: DesktopOptions['reserved']; config?: object; body?: () => Rect | null; moving?: () => boolean; appHidden?: () => boolean; performing?: () => boolean; mouse?: DesktopOptions['mouse']; blacklist?: object;
  group?: (make: (kind: string) => BrowserWindow) => DesktopOptions['group'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-assembly-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(o.config ?? {}));
  if (o.blacklist) writeFileSync(join(dir, 'blacklist.json'), JSON.stringify(o.blacklist));
  const calls: string[] = [];
  /** The kind of each window the group was asked for. */
  const grouped: string[] = [];
  /** Each panel's last bounds, in the fake DIP space. */
  const bounds = new Map<string, Rectangle>();
  let id = 0;
  const routes = new Map<number, string>();
  const pages = new Map<string, { page: PageSession; ops: ReadonlyMap<string, Handler<PageSession>> }>();
  const contents = new Map<string, EventEmitter>(), windows = new Map<string, EventEmitter>();
  const makeWindow = (kind: string) => {
    o.makeWindow?.(kind);
    const next = ++id;
    routes.set(next, `/${kind}`);
    const win = fakeWindow(`/${kind}`, next, (line) => calls.push(line), (route, b) => bounds.set(route, b));
    contents.set(`/${kind}`, win.webContents);
    windows.set(`/${kind}`, win);
    return win as unknown as BrowserWindow;
  };
  const desktop = new DesktopAssembly({
    configPath: join(dir, 'config.json'), blacklistPath: join(dir, 'blacklist.json'), argv: [],
    // Each window made at once, as by a group with no window yet.
    group: o.group?.(makeWindow) ?? { request: (kind, _url, take) => {
      grouped.push(kind);
      take(makeWindow(kind), false);
      return () => {};
    }, opens: () => null, check() {} },
    url: (route) => `app://x/stack.html#${route}`,
    toDip: (f) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h }),
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } }],
    cursorDip: () => ({ x: 0, y: 0 }), mouse: o.mouse ?? (() => ({ x: 0, y: 0 })), clickThroughAll: () => false, systemPaused: o.systemPaused ?? (() => false),
    idleSeconds: o.idleSeconds ?? (() => 0),
    trayBounds: () => null,
    mouseDowns: o.mouseDowns ?? (() => () => {}), buttonsDown: o.buttonsDown ?? (() => false),
    unread: o.unread ?? (() => null),
    dockChanged() {},
    appHidden: o.appHidden ?? (() => false), performing: o.performing ?? (() => false),
    ringOpened() {},
    notifier: { post: async (note) => { calls.push(`note ${note.text}`); return true; }, withdraw: (ids) => { if (ids.length > 0) calls.push(`withdraw ${ids.join()}`); } }, systemNotes: () => true,
    covers: () => [], reserved: o.reserved ?? (() => []), bust: () => null,
    guard: { origin: 'app://x', openExternal() {}, popUpMenu() {}, uiLog: join(dir, 'ui.log'), recordError() {} },
    register: (contents, page, ops) => {
      pages.set(routes.get(contents.id)!, { page, ops });
    },
    unregister: () => {},
    baseOps: new Map(), switchTo: ([id]) => { calls.push(`switch ${id}`); return { ok: true }; },
    request: o.request ?? (async () => ({ status: 503, body: '{}' })),
    lookTarget: o.lookTarget ?? (async () => ({ why: 'no_focus' })),
    feed: o.feed ?? null,
    sample: () => {
      const now = performance.now() / 1000, body = o.body ? o.body() : { x: 600, y: 100, w: 200, h: 400 };
      return { now, body, stand: null, visual: null, head: null, bodyAt: now, moving: o.moving?.() ?? false, dragging: false,
        placement: body && { x: body.x + body.w / 2, y: body.y, scale: 1, displayId: 1 } };
    },
    avatarHidden: o.hidden ?? (() => false), frontFullscreen: () => false,
    hover: o.hover ?? (() => ({ present: false, within: () => false })),
    state: o.state ?? (() => ({})),
    actions: { look() {}, collaborate: async () => { calls.push('collaborate'); }, setHidden() {}, resetPosition() {}, photo() {},
      quit() {} },
    present: (_token, side, phase) => {
      calls.push(`present ${side} ${phase}`);
      return true;
    },
    playSound() {},
    openMain: (route) => calls.push(`openMain ${route}`),
    drop: (paths, opens) => {
      calls.push(`drop ${paths.join()} ${opens}`);
      return opens;
    },
    log: () => {},
  });
  const heard = new Map<number, unknown[]>();
  let subscriptions = 0;
  /** One page document, for `watch`es that subscribe from the same page. */
  const page = () => new PageSession((sub, _stream, _kind, payload) => { if (payload) heard.get(sub)?.push(JSON.parse(payload.data)); });
  /** What `route`'s page got on `op` (subscribed now), as the parsed `data` of each push; a new page unless `from` is given. */
  const watch = (route: string, op: string, from = page()) => {
    const got: unknown[] = [], id = ++subscriptions;
    heard.set(id, got);
    pages.get(route)!.ops.get(op)!([id], from);
    return got;
  };
  const call = (route: string, op: string, args: unknown[]) => pages.get(route)!.ops.get(op)!(args, new PageSession(() => {}));
  const done = () => {
    if (!open.delete(done)) return;
    desktop.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  open.add(done);
  return { desktop, configPath: join(dir, 'config.json'), calls, grouped, bounds, page, watch, call, done, contents, windows };
}

/** `setup` on a real PanelGroup: a window made directly has a page process of its own, one a page opens lives in its opener's.
 *  `run` lets every page that is not hung load and run its scripts; `draw` has `route`'s page show its content. */
function sharedSetup() {
  interface Page { route: string; win: BrowserWindow; process: { hung: boolean }; ready: boolean; scripts: { code: string; done(): void }[];
    opens(d: { url: string }): WindowOpenHandlerResponse }
  const live = new Set<Page>();
  const at = (route: string) => [...live].find((p) => p.route === route);
  const crash = (process: Page['process']) => {
    for (const p of [...live]) if (p.process === process) p.win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  };
  const h = setup({ group: (make) => new PanelGroup({ options: () => ({}), make: (kind, options) => {
    const win = make(kind), by = (options as { webContents?: unknown }).webContents, opener = [...live].find((p) => p.win.webContents === by);
    const page: Page = { route: `/${kind}`, win, process: opener?.process ?? { hung: false }, ready: false, scripts: [], opens: () => ({ action: 'deny' }) };
    Object.assign(win.webContents, {
      setWindowOpenHandler: (opens: Page['opens']) => { page.opens = opens; },
      executeJavaScript: (code: string) => new Promise<void>((done) => page.scripts.push({ code, done })),
      forcefullyCrashRenderer: () => setImmediate(() => crash(page.process)),
    });
    live.add(page);
    win.on('closed', () => live.delete(page));
    return win;
  } }) });
  const run = async () => {
    for (let busy = true; busy;) {
      busy = false;
      await settle(2);
      for (const p of [...live].filter((x) => !x.process.hung)) {
        busy ||= !p.ready || p.scripts.length > 0;
        if (!p.ready) p.win.webContents.emit('dom-ready');
        p.ready = true;
        for (const { code, done } of p.scripts.splice(0)) {
          const url = /window\.open\((.*)\)/.exec(code)?.[1];
          const r = url && p.opens({ url: JSON.parse(url) as string });
          if (r && r.action === 'allow') r.createWindow!({ webContents: p.win.webContents } as BrowserWindowConstructorOptions);
          done();
        }
      }
    }
  };
  const draw = (route: string) => {
    if (!at(route) || at(route)!.process.hung) return;
    h.call(route, 'window.setContentSize', [{ width: 340, height: 300 }]);
    h.call(route, 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 340, height: 300 }]]);
  };
  return { ...h, run, window: (route: string) => at(route)?.win,
    crash: (route: string) => { const p = at(route); if (p) crash(p.process); },
    hang: (route: string, hung = true) => { at(route)!.process.hung = hung; },
    /** Whether `open` puts `route`'s panel on the screen. */
    shows: async (route: string, open: () => void) => {
      const from = h.calls.length;
      open();
      await run();
      draw(route);
      return h.calls.slice(from).includes(`show ${route}`);
    } };
}
const TRAY = { x: 100, y: 950, w: 30, h: 30 };

/** The assemblies a failed test left running: their timers would keep the test process alive. */
const open = new Set<() => void>();
afterEach(() => {
  for (const done of [...open]) done();
});

/** A pending approval's card as agentd's `GET /stack` lists it. */
function pendingApproval(id: string): Record<string, unknown> {
  return { id, kind: 'approval', at: Date.now(), presentation: { mode: 'card', system_note: false } };
}

/** agentd answering `GET /stack` with `pending` as it is at each read, and every other request as the default 503; its feed's
 *  `reread` has the stack read again. */
function approvalsAgentd(pending: Record<string, unknown>[]): { request: AgentdApi['text']; feed: EventSource; reread(): Promise<void> } {
  const reloads = new Set<() => void>();
  return {
    request: async (method, path) => (method === 'GET' && path === '/stack'
      ? { status: 200, body: JSON.stringify({ cards: pending, notes: [], now: 0 }) } : { status: 503, body: '{}' }),
    feed: { subscribe: (_onEvent, onReload) => {
      if (onReload) reloads.add(onReload);
      return () => { if (onReload) reloads.delete(onReload); };
    } },
    reread: async () => {
      for (const reload of reloads) reload();
      await settle();
    },
  };
}

test('a mood event loads the mood bubble and reaches its page; with 头顶气泡 off, or her hidden, none does', async () => {
  for (const [showMood, hidden, loads] of [[true, false, true], [false, false, false], [true, true, false]] as const) {
    const kinds: string[] = [];
    let mood = () => {};
    const h = setup({ makeWindow: (kind) => kinds.push(kind), state: () => ({ showMood }), hidden: () => hidden,
      feed: { subscribe: (onEvent) => {
        mood = () => onEvent({ event: 'mood', id: '1', data: '{"face":"happy"}' });
        return () => {};
      } } });
    h.desktop.start();
    mood();
    await settle();
    assert.equal(kinds.includes('mood'), loads, `on ${showMood}, hidden ${hidden}`);
    if (loads) assert.deepEqual(h.watch('/mood', 'feed.subscribe'), [{ face: 'happy' }]);
    h.done();
  }
});

test('with 状态图标 off neither a presence, an unread nor a line starts the chip; turned on it starts, turned off it closes', async () => {
  const kinds: string[] = [];
  let showPresence = 'off', line = () => {};
  const idle = JSON.stringify({ role: { state: 'idle', body: { activity: 'idle', mood: 'happy' } }, pending: {}, sessions: [] });
  const h = setup({ makeWindow: (kind) => kinds.push(kind), request: async () => ({ status: 200, body: idle }),
    state: () => ({ showPresence }), unread: () => ({ count: 1, text: '第一句。' }),
    feed: { subscribe: (onEvent) => {
      line = () => onEvent({ event: 'line', id: '1', data: '{}' });
      return () => {};
    } } });
  h.desktop.start();
  line();
  await settle();
  h.desktop.notice('开始');
  h.desktop.inboxChanged();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), []);
  showPresence = 'auto';
  h.desktop.pushState();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip']);
  showPresence = 'off';
  h.desktop.pushState();
  showPresence = 'auto';
  h.desktop.pushState();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip', 'chip'], 'the chip closed while off, so on loads it again');
  h.done();
});

test('turning 悬停提示 off closes the open dock and stops the hover reads', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let showHoverHints = true, reads = 0;
  const h = setup({ state: () => ({ showHoverHints, showPresence: 'off' }), hover: () => {
    reads += 1;
    return { present: true, within: () => true };
  } });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const run = () => {
    for (let i = 0; i < 90; i++) {
      now += 34;
      t.mock.timers.tick(34);
    }
  };
  h.desktop.start();
  run();
  assert.equal(h.desktop.dockShown, true);
  showHoverHints = false;
  h.desktop.pushState();
  run();
  assert.equal(h.desktop.dockShown, false);
  reads = 0;
  run();
  assert.equal(reads, 0);
});

test('the page of her icons hears that the pointer rests on her, with 悬停提示 off too, until it has left her and the icons', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0, on = false, mouse = { x: 0, y: 0 };
  const h = setup({ state: () => ({ showHoverHints: false }), mouse: () => mouse, hover: () => ({ present: true, within: () => on }), unread: () => ({ count: 1, text: '第一句。' }) });
  t.mock.method(performance, 'now', () => now);
  const run = (ms: number) => {
    for (let i = 0; i < ms / 34; i++) {
      now += 34;
      t.mock.timers.tick(34);
    }
  };
  h.desktop.start();
  h.desktop.inboxChanged();
  h.call('/chip', 'window.setContentSize', [CHIP_PANEL]);
  h.call('/chip', 'window.setInteractiveRegions', [
    [{ x: 324, y: 4, width: 34, height: 34 }, { x: 408, y: 4, width: 34, height: 34 }], [{ x: 324, y: 4, w: 34, h: 34 }]]);
  const states = h.watch('/chip', 'desktop.onState') as { dock: { open: boolean; over?: boolean } }[];
  const over = () => states.at(-1)?.dock.over === true;
  run(1000);
  assert.equal(over(), false);
  [on, mouse] = [true, { x: 700, y: 300 }];
  run(1000);
  assert.deepEqual([over(), h.desktop.dockShown], [true, false]);
  const icons = h.desktop.visibleCards()[0]!;
  // The last of the row out from the column.
  [on, mouse] = [false, { x: icons.x + 84 + icons.w / 2, y: icons.y + icons.h / 2 }];
  run(2000);
  assert.equal(over(), true, 'on the icons');
  mouse = { x: 5, y: 5 };
  run(2000);
  assert.equal(over(), false, 'elsewhere');
});

test('while she dances her buttons close and stay away, and an ask is a notification without her gesture; both come back after it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0, performing = false, x = 0;
  const pending: Record<string, unknown>[] = [], agentd = approvalsAgentd(pending);
  const h = setup({ performing: () => performing, mouse: () => ({ x, y: 0 }), hover: () => ({ present: true, within: () => true }), request: agentd.request, feed: agentd.feed });
  t.mock.method(performance, 'now', () => now);
  const shown = () => {
    for (let i = 0; i < 90; i++) {
      now += 34;
      t.mock.timers.tick(34);
    }
    return h.desktop.dockShown;
  };
  pending.push(pendingApproval('a0'));
  h.desktop.start();
  h.desktop.agentd(true);
  await settle();
  assert.equal(shown(), true);
  h.calls.length = 0;
  performing = true;
  h.desktop.pushState();
  assert.deepEqual(h.calls.filter((c) => c.startsWith('note')), ['note 有一项操作等你批准'], 'the ask whose card goes');
  assert.equal(shown(), false);
  const states = h.watch('/dock', 'desktop.onState') as { performing: boolean }[];
  assert.equal(states.at(-1)!.performing, true);
  h.calls.length = 0;
  pending.push(pendingApproval('a1'));
  await agentd.reread();
  assert.deepEqual(h.calls.filter((c) => /^(note|present)/.test(c)), ['note 有一项操作等你批准']);
  performing = false;
  h.desktop.pushState();
  x = 1;
  assert.equal(shown(), true);
  h.done();
});

test('with a card on her only free side her buttons close and stay away, and open again as it goes', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let now = 0;
  const h = setup({ body: () => ({ x: 1260, y: 0, w: 200, h: 650 }), hover: () => ({ present: true, within: () => true }) });
  t.mock.method(performance, 'now', () => now);
  const shown = () => {
    for (let i = 0; i < 60; i++) {
      now += 34;
      t.mock.timers.tick(34);
    }
    return h.desktop.dockShown;
  };
  h.desktop.start();
  h.desktop.notice('开始');
  assert.equal(shown(), true);
  h.call('/dock', 'window.setContentSize', [{ width: 288, height: 178 }]);
  h.call('/dock', 'window.setInteractiveRegions', [[{ x: 16, y: 16, width: 256, height: 146 }]]);
  assert.equal(shown(), true);
  h.call('/bubble', 'window.setContentSize', [{ width: 452, height: 824 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 52, y: 16, width: 384, height: 460 }, { x: 106, y: 498, width: 330, height: 116 }]]);
  assert.equal(shown(), false);
  h.call('/bubble', 'window.setInteractiveRegions', [[]]);
  assert.equal(shown(), true);
  h.done();
});

test('her buttons close as she walks off and stay closed when she stops under a pointer that has not moved', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0, moving = false;
  const h = setup({ moving: () => moving, hover: () => ({ present: true, within: () => true }) });
  t.mock.method(performance, 'now', () => now);
  const shown = () => {
    for (let i = 0; i < 60; i++) {
      now += 34;
      t.mock.timers.tick(34);
    }
    return h.desktop.dockShown;
  };
  h.desktop.start();
  assert.equal(shown(), true);
  moving = true;
  assert.equal(shown(), false);
  moving = false;
  assert.equal(shown(), false);
});

test('a presence event reaches the page without a request, over a read still under way; a feed gap reads it once', async () => {
  const reads: ((mood: string) => void)[] = [], listeners = new Set<(e: StreamEvent) => void>(), reloads = new Set<() => void>();
  const presence = (mood: string) => ({ role: { state: 'idle', body: { activity: 'idle', mood } }, pending: {}, sessions: [] });
  const h = setup({
    request: async (_method, path) => (path !== '/desktop/presence' ? { status: 503, body: '{}' }
      : new Promise((resolve) => reads.push((mood) => resolve({ status: 200, body: JSON.stringify(presence(mood)) })))),
    feed: { subscribe: (onEvent, onReload) => {
      listeners.add(onEvent);
      if (onReload) reloads.add(onReload);
      return () => { listeners.delete(onEvent); };
    } },
  });
  const event = (value: object) => { for (const l of listeners) l({ id: null, event: 'presence', data: JSON.stringify(value) }); };
  h.desktop.start();
  h.desktop.notice('开始');
  const shown = h.watch('/bubble', 'desktop.onPresence') as ReturnType<typeof presence>[];
  assert.equal(reads.length, 1);
  event({ seq: 2, ...presence('happy') });
  event({ seq: 3 });
  reads[0]!('stale');
  await settle();
  assert.deepEqual(shown.map((p) => p.role.body.mood), ['happy']);
  assert.equal(reads.length, 1);
  for (const reload of reloads) reload();
  assert.equal(reads.length, 2);
  reads[1]!('sad');
  await settle();
  assert.deepEqual(shown.map((p) => p.role.body.mood), ['happy', 'sad']);
  h.done();
});

test('an agentd away for 3 s is told to the chip, a restart within them is not, and the next presence clears it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Set<(e: StreamEvent) => void>();
  const presence = { role: { state: 'working' }, pending: { waiting: 2 }, sessions: [] };
  const h = setup({ feed: { subscribe: (onEvent) => { listeners.add(onEvent); return () => { listeners.delete(onEvent); }; } } });
  const event = () => { for (const l of listeners) l({ id: null, event: 'presence', data: JSON.stringify(presence) }); };
  h.desktop.start();
  h.desktop.agentd(true);
  event();
  const told = h.watch('/chip', 'desktop.onPresence');
  h.desktop.agentd(false);
  t.mock.timers.tick(2900);
  h.desktop.agentd(true);
  t.mock.timers.tick(2900);
  assert.deepEqual(told, [presence]);
  // Each state of the supervisor that is not running: the time counts from the first.
  h.desktop.agentd(false);
  t.mock.timers.tick(2900);
  h.desktop.agentd(false);
  t.mock.timers.tick(100);
  assert.deepEqual(told, [presence, { offline: true }]);
  h.desktop.agentd(true);
  event();
  assert.deepEqual(told, [presence, { offline: true }, presence]);
  h.done();
});

/** The bubble page showing its confirm card, as BubbleRoot reports it. */
const confirmCard = (h: { call: (route: string, op: string, args: unknown[]) => unknown }) => {
  h.call('/bubble', 'window.setContentSize', [{ width: 380, height: 200 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 16, y: 22, width: 348, height: 162 }]]);
};

test('an approval shows as soon as its card is drawn, with her gesture, which ends as the approval goes', async () => {
  const pending = [pendingApproval('a1')], agentd = approvalsAgentd(pending);
  const h = setup({ request: agentd.request, feed: agentd.feed });
  h.desktop.start();
  h.desktop.agentd(true);
  await settle();
  confirmCard(h);
  assert.deepEqual(h.calls, ['show /bubble', 'present right open']);
  pending.length = 0;
  await agentd.reread();
  assert.deepEqual(h.calls.slice(2), ['present right close']);
  h.done();
});

test('a card\'s field gets the keyboard and gives it back without 快速输入 open, so she walks and answers clicks', async () => {
  const h = setup();
  h.desktop.start();
  h.desktop.notice('开始');
  confirmCard(h);
  h.calls.length = 0;
  await h.call('/bubble', 'window.takeKey', []);
  assert.deepEqual([h.calls, h.desktop.quickInputOpen, h.desktop.holdsWalks], [['focus /bubble'], false, false]);
  await h.call('/bubble', 'window.releaseKey', []);
  assert.deepEqual(h.calls.slice(1), ['hide /bubble', 'show /bubble']);
  h.done();
});

test('files dropped on the bubble reach the shell by path; a drop with none on this computer is refused', async () => {
  const h = setup();
  h.desktop.start();
  h.desktop.notice('开始');
  assert.equal(await h.call('/bubble', 'desktop.drop', [['/a/a.pdf', ''], false]), false);
  assert.deepEqual(h.calls.filter((c) => c.startsWith('drop')), ['drop /a/a.pdf false']);
  assert.throws(() => h.call('/bubble', 'desktop.drop', [[''], true]), { code: 'failed' });
  h.done();
});

test('only the input opened by the first click closes on a double click, with no echo for a reply', () => {
  const h = setup();
  h.desktop.start();
  const first = h.desktop.openQuickInput();
  const commands = h.watch('/bubble', 'desktop.onCommand') as { kind: string }[];
  h.desktop.closeQuickInput(first);
  assert.deepEqual(commands.at(-1), { kind: 'closeInput', inputId: first });
  commands.length = 0;
  h.call('/bubble', 'window.takeKey', ['reply']);
  h.desktop.closeQuickInput(first);
  h.call('/bubble', 'window.releaseKey', []);
  assert.equal(commands.some(c => c.kind === 'open'), false);
  assert.ok(h.desktop.quickInputOpen);
  h.call('/bubble', 'window.releaseKey', ['reply']);
  assert.ok(!h.desktop.quickInputOpen);
  h.done();
});

test('a click outside of quick input tells its page, not one on her, on a panel of hers or the start of a drag; its shortcut closes it only with the keyboard in it', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let press = (_at: { x: number; y: number }) => {}, down = false, mouse = { x: 0, y: 0 }, onHer = false;
  const h = setup({ mouseDowns: (listener) => { press = listener; return () => { press = () => {}; }; }, buttonsDown: () => down, mouse: () => mouse,
    hover: () => ({ present: true, within: () => onHer }), reserved: () => [{ x: 1200, y: 16, w: 300, h: 100 }] });
  h.desktop.start();
  h.desktop.openQuickInput();
  h.call('/bubble', 'window.setContentSize', [{ width: 352, height: 280 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 16, y: 22, width: 320, height: 44 }]]);
  const commands = h.watch('/bubble', 'desktop.onCommand') as { kind: string; from?: string }[];
  const click = (at: { x: number; y: number }, to = at) => {
    commands.length = 0;
    [mouse, down] = [at, true];
    press(at);
    t.mock.timers.tick(100);
    mouse = to;
    t.mock.timers.tick(100);
    assert.equal(commands.length, 0, 'nothing before the button is up');
    down = false;
    t.mock.timers.tick(100);
    return commands.filter((c) => c.kind === 'leaveInput').map((c) => c.from);
  };
  t.mock.timers.tick(100);
  const box = h.bounds.get('/bubble')!, inBox = { x: box.x + 30, y: 1000 - box.y - 40 };
  assert.deepEqual(click({ x: 60, y: 900 }), ['outside']);
  assert.deepEqual(click({ x: 60, y: 900 }, { x: 200, y: 700 }), [], 'a drag');
  const hold = (at: { x: number; y: number }) => {
    [mouse, down] = [at, true];
    press(at);
  };
  const release = (to: { x: number; y: number }) => {
    commands.length = 0;
    [mouse, down] = [to, false];
    t.mock.timers.tick(100);
    return commands.filter((c) => c.kind === 'leaveInput').length;
  };
  hold({ x: 60, y: 900 });
  assert.equal(release({ x: 200, y: 700 }), 0, 'a drag between two ticks');
  assert.deepEqual(click(inBox), [], 'the box');
  assert.deepEqual(click({ x: inBox.x, y: 1000 - box.y - 200 }), ['outside'], 'the clear part of its window');
  assert.deepEqual(click({ x: 1300, y: 60 }), [], 'the downloads');
  onHer = true;
  assert.deepEqual(click({ x: 700, y: 300 }), [], 'her');
  onHer = false;
  hold({ x: 60, y: 900 });
  h.desktop.openQuickInput();
  assert.equal(release({ x: 60, y: 900 }), 0, 'a press on the box before this one');
  assert.deepEqual(click({ x: 60, y: 900 }), ['outside']);
  const shortcut = () => {
    commands.length = 0;
    h.desktop.toggleQuickInput();
    return commands.map((c) => c.from ?? c.kind).at(-1);
  };
  h.calls.length = 0;
  assert.equal(shortcut(), undefined, 'another app has the keyboard: the same box gets it, with what it holds');
  assert.ok(h.calls.includes('focus /bubble'), h.calls.join());
  Object.assign(h.windows.get('/bubble')!, { isFocused: () => true });
  assert.equal(shortcut(), 'hotkey');
  h.done();
});

/** The chip page: its column, 118 tall, drawn while its anchor has room, reported a moment after it changes. */
function chipPage(h: ReturnType<typeof setup>) {
  const anchors = h.watch('/chip', 'window.onAnchor') as { docked: string | null }[];
  let drawn: boolean | null = null;
  return { anchors, render() {
    const draws = !anchors.at(-1)?.docked;
    if (draws === drawn) return;
    drawn = draws;
    h.call('/chip', 'window.setInteractiveRegions', draws
      ? [[{ x: 324, y: 4, width: 34, height: 118, drag: true }], [{ x: 324, y: 4, w: 34, h: 118 }]] : [[], []]);
    h.call('/chip', 'window.setContentSize', [{ width: 682, height: 256 }]);
  } };
}

test('beside a card that leaves the status column no room it goes once and stays away, and comes back as the card closes or she steps down', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let hidden = false, y = 20;
  // Her other side is taken too.
  const h = setup({ hidden: () => hidden, body: () => ({ x: 600, y, w: 300, h: 900 }), reserved: () => [{ x: 0, y: 0, w: 690, h: 982 }], unread: () => ({ count: 1, text: '第一句。' }) });
  h.desktop.start();
  h.desktop.inboxChanged();
  h.desktop.notice('开始');
  const chip = chipPage(h);
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 30; i += 1) {
      now += 34;
      t.mock.timers.tick(34);
      chip.render();
    }
  };
  chip.render();
  run(2);
  const windows = () => h.calls.filter((c) => c.endsWith('/chip'));
  assert.deepEqual(windows(), ['show /chip']);
  h.call('/bubble', 'window.setContentSize', [{ width: 412, height: 760 }]);
  const card = [{ x: 16, y: 22, width: 380, height: 722 }];
  h.call('/bubble', 'window.setInteractiveRegions', [card]);
  const told = chip.anchors.length;
  run(10);
  assert.ok(chip.anchors.slice(told).every((a) => a.docked === 'noroom'), JSON.stringify(chip.anchors));
  assert.deepEqual(windows(), ['show /chip', 'hide /chip']);
  hidden = true;
  run(2);
  hidden = false;
  run(2);
  assert.deepEqual(windows(), ['show /chip', 'hide /chip'], 'she was away and is back, with the card still there');
  h.call('/bubble', 'window.setInteractiveRegions', [[]]);
  run(3);
  assert.deepEqual(windows(), ['show /chip', 'hide /chip', 'show /chip']);
  h.calls.length = 0;
  h.call('/bubble', 'window.setInteractiveRegions', [card]);
  run(3);
  assert.deepEqual(windows(), ['hide /chip']);
  // Over her head there is room now for its marks, not for the tallest column.
  y = -150;
  run(3);
  assert.deepEqual(windows(), ['hide /chip', 'show /chip']);
  h.done();
});

test('while the user has hidden the app a card and the column that come wait, and show once it is back; what the user opens shows at once', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let appHidden = false;
  const h = setup({ appHidden: () => appHidden, unread: () => ({ count: 1, text: '第一句。' }), state: () => ({ showHoverHints: false }) });
  h.desktop.start();
  h.desktop.inboxChanged();
  h.desktop.notice('开始');
  appHidden = true;
  chipPage(h).render();
  confirmCard(h);
  t.mock.timers.tick(20_000);
  h.call('/bubble', 'window.releaseKey', []);
  assert.deepEqual(h.calls, []);
  h.desktop.openWheel({ x: 700, y: 500 });
  h.call('/cmd', 'window.setContentSize', [{ width: 520, height: 520 }]);
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 520, height: 520 }]]);
  assert.deepEqual(h.calls, ['show /cmd', 'focus /cmd']);
  h.desktop.close();
  h.calls.length = 0;
  appHidden = false;
  t.mock.timers.tick(100);
  assert.deepEqual(h.calls.toSorted(), ['show /bubble', 'show /chip']);
  appHidden = true;
  h.call('/bubble', 'window.releaseKey', []);
  t.mock.timers.tick(5000);
  assert.deepEqual(h.calls.length, 2, 'the app hidden with both on the desktop');
  h.done();
});

test('while the user has hidden the app an approval and a question come as system notifications, taken back once answered', async () => {
  const pending = [pendingApproval('a1'), { ...pendingApproval('q1'), kind: 'question' }];
  const agentd = approvalsAgentd(pending);
  const h = setup({ appHidden: () => true, request: agentd.request, feed: agentd.feed });
  h.desktop.start();
  h.desktop.agentd(true);
  await settle();
  assert.deepEqual(h.calls, ['note 有一项操作等你批准', 'note 有一个问题等你回答']);
  pending.shift();
  await agentd.reread();
  assert.deepEqual(h.calls.slice(2), ['withdraw a1']);
  h.done();
});

test('a panel by her is placed 60 times a second while she walks; it is 30 while she stands and while none shows', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0, reads = 0, moving = false;
  t.mock.method(performance, 'now', () => now);
  const h = setup({ moving: () => moving, hover: () => ({ present: true, within: () => false }), body: () => {
    reads += 1;
    return { x: 600, y: 100, w: 200, h: 400 };
  } });
  const second = () => {
    reads = 0;
    for (let i = 0; i < 1000; i++) {
      now += 1;
      t.mock.timers.tick(1);
    }
    return Math.round(reads / 10) * 10;
  };
  h.desktop.start();
  moving = true;
  assert.equal(second(), 30, 'she walks without a panel');
  moving = false;
  h.desktop.notice('开始');
  confirmCard(h);
  second();
  assert.equal(second(), 30, 'she stands');
  moving = true;
  second();
  assert.equal(second(), 60, 'she walks');
  moving = false;
  second();
  assert.equal(second(), 30, 'she stands again');
  h.done();
});

test('the page of a showing bubble hears when the user goes away and comes back', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let idle = 0, paused = false;
  const h = setup({ idleSeconds: () => idle, systemPaused: () => paused });
  h.desktop.start();
  h.desktop.notice('开始');
  confirmCard(h);
  const states = h.watch('/bubble', 'desktop.onState') as { away: boolean }[], away = () => states.at(-1)!.away;
  assert.equal(away(), false);
  idle = 60;
  t.mock.timers.tick(100);
  assert.equal(away(), true);
  idle = 0;
  t.mock.timers.tick(100);
  assert.equal(away(), false);
  paused = true;
  h.desktop.pushState();
  assert.equal(away(), true, 'locked right after a key press');
  h.done();
});

test('that her voice does not speak the reply language is told on a card until the user had it before them', () => {
  let push = (_event: string) => {};
  const h = setup({ config: { name: 'x' }, feed: { subscribe: (listener) => {
    push = (event) => listener({ event, id: null, data: '{}' });
    return () => {};
  } } });
  h.desktop.start();
  push('voice_unspoken');
  const pushes = h.watch('/bubble', 'stack.onCards') as { cards: { id: string }[] }[];
  const shown = () => pushes.at(-1)!.cards.map((c) => c.id);
  assert.deepEqual(shown(), ['voice-unspoken']);
  assert.deepEqual(JSON.parse(readFileSync(h.configPath, 'utf8')), { name: 'x' });
  h.call('/bubble', 'stack.collapse', ['voice-unspoken']);
  assert.deepEqual(JSON.parse(readFileSync(h.configPath, 'utf8')), { name: 'x', voice_unspoken_told: true });
  const before = pushes.length;
  push('voice_unspoken');
  assert.equal(pushes.length, before);
});

test('a saved voice interface that is gone is told on a card and becomes the built-in Breeze once the user had it before them', () => {
  let away = false;
  const h = setup({ config: { voice_provider: 'gsv_remote', services: { tts: { url: 'http://gpu-box:9888' } } }, systemPaused: () => away });
  const saved = () => JSON.parse(readFileSync(h.configPath, 'utf8')) as Record<string, unknown>;
  h.desktop.start();
  const pushes = h.watch('/bubble', 'stack.onCards') as { cards: { title: string }[] }[];  // her bubble opened for it
  assert.deepEqual(pushes.at(-1)!.cards.map((c) => c.title), ['口型同步接口已移除，语音已改用应用内置的 Breeze']);
  assert.equal(saved().voice_provider, 'gsv_remote', 'a quit now shows the card again');
  away = true;
  h.call('/bubble', 'stack.collapse', ['voice-changed']);
  assert.equal(saved().voice_provider, 'gsv_remote', 'its time ran out on a locked screen');
  h.desktop.start();
  away = false;
  h.call('/bubble', 'stack.collapse', ['voice-changed']);
  assert.deepEqual(saved(), { voice_provider: 'breeze_cpp', services: { tts: { url: 'http://gpu-box:9888' } } }, 'nothing else she saved is touched');
});

test('a list of the only windows to read and title patterns of an earlier version are told on cards; agentd is asked to forget the list once the user had its card before them', () => {
  const opened: string[] = [], forgets: unknown[] = [];
  const h = setup({ blacklist: { mode: 'allow', allow: { app_names: ['Code'] }, title_patterns: ['^工资'] }, makeWindow: kind => opened.push(kind),
    request: async (method, path, body) => {
      if (method !== 'DELETE') return { status: 503, body: '{}' };
      forgets.push([path, body]);
      return { status: 200, body: '{"removed":true}' };
    } });
  h.desktop.start();
  const cards = (h.watch('/bubble', 'stack.onCards') as { cards: { id: string }[] }[]).at(-1)!.cards.map((c) => c.id);
  assert.deepEqual(cards.sort(), ['old-titles', 'only-listed']);
  h.desktop.stop();
  opened.length = 0;
  h.desktop.agentd(false);
  assert.deepEqual(opened, [], 'stopping agentd during quit cannot reopen a window for an unread notice');
  h.desktop.start();
  h.call('/bubble', 'stack.collapse', ['old-titles']);
  assert.deepEqual(forgets, []);
  h.call('/bubble', 'stack.collapse', ['only-listed']);
  assert.deepEqual(forgets, [['/blacklist', { field: 'mode', value: 'allow' }]]);
});

test('until she is on the screen the bubble page is not loaded, so no time of its cards runs out unseen; then it is, with the words that came', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let body: Rect | null = null;
  const h = setup({ body: () => body });
  h.desktop.start();
  h.desktop.notice('failed');
  t.mock.timers.tick(5000);
  assert.ok(!h.grouped.includes('bubble'));
  body = { x: 600, y: 100, w: 200, h: 400 };
  t.mock.timers.tick(100);
  assert.deepEqual(h.grouped.filter((k) => k === 'bubble'), ['bubble']);
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), [{ kind: 'notice', text: 'failed' }]);
  h.done();
});

test('what waits for the bubble page is still told when the user opens the input box meanwhile, and after one that closes', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const notice = { kind: 'notice', text: 'failed' };
  const waiting = () => {
    const h = setup({ body: () => null });
    h.desktop.start();
    h.desktop.notice('failed');
    t.mock.timers.tick(3000);
    assert.ok(!h.grouped.includes('bubble'));
    return h;
  };
  const opened = waiting(), closed = waiting();
  const inputId = opened.desktop.openQuickInput();
  t.mock.timers.tick(100);
  assert.deepEqual(opened.watch('/bubble', 'desktop.onCommand'), [notice, { kind: 'open', mode: 'input', inputId }]);
  const gone = closed.desktop.openQuickInput({ kind: 'scope', path: '/work' } as never);
  t.mock.timers.tick(100);
  closed.desktop.closeQuickInput(gone);
  assert.deepEqual(closed.watch('/bubble', 'desktop.onCommand'), [notice]);
  for (const h of [opened, closed]) h.done();
});

test('without her on the screen the input box opens at once, and a bubble with a card after 10 s', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = t.mock.method(performance, 'now', () => at);
  let at = 1000;
  const typed = setup({ body: () => null }), told = setup({ body: () => null });
  for (const h of [typed, told]) h.desktop.start();
  typed.desktop.openQuickInput();
  assert.ok(typed.grouped.includes('bubble'));
  told.desktop.notice('failed');
  at += 9000;
  t.mock.timers.tick(100);
  assert.ok(!told.grouped.includes('bubble'));
  at += 1100;
  t.mock.timers.tick(100);
  assert.ok(told.grouped.includes('bubble'));
  clock.mock.restore();
  for (const h of [typed, told]) h.done();
});

test('a cold bubble page that subscribes late still hears the command that woke it, and a later page does not', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = setup();
  h.desktop.start();
  h.desktop.notice('角色在忙，等这一轮做完');
  t.mock.timers.tick(10_000);
  const page = h.page();
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand', page), [{ kind: 'notice', text: '角色在忙，等这一轮做完' }]);
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand', page), [{ kind: 'notice', text: '角色在忙，等这一轮做完' }],
    'each of its subscriptions hears it');
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), []);
  h.done();
});

test('a notice that comes while a cold bubble loads for 快速输入 leaves the input to its page', () => {
  const h = setup();
  h.desktop.start();
  const inputId = h.desktop.openQuickInput({ kind: 'scope', path: '/work' } as never);
  h.desktop.notice('开始');
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), [{ kind: 'scope', path: '/work' }, { kind: 'open', mode: 'input', inputId }, { kind: 'notice', text: '开始' }]);
  h.done();
});

test('tray clicks leave a loading console open and a blur at the icon cannot invert the click', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const icon = { x: 100, y: 950, w: 30, h: 30 };
  let cursor = { x: 110, y: 960 };
  const h = setup({ mouse: () => cursor });
  h.desktop.start();
  const click = () => h.desktop.toggleConsole(icon);
  click();
  const win = h.windows.get('/console')!;
  const first = (h.watch('/console', 'desktop.onCommand')[0] as { id: number }).id;
  const regions = () => h.call('/console', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 310, height: 240 }]]);
  regions();
  click();
  assert.ok(h.desktop.consoleOpen);
  assert.ok(!h.calls.includes('show /console'));
  h.call('/console', 'window.setContentSize', [{ width: 310, height: 240 }]);
  assert.ok(h.calls.includes('show /console'));
  h.call('/console', 'character.switchTo', ['birch']);
  assert.equal(h.calls.at(-1), 'switch birch');
  win.emit('blur');
  t.mock.timers.tick(100);
  click();
  assert.ok(!h.desktop.consoleOpen);
  t.mock.timers.tick(1000);
  assert.throws(() => h.call('/console', 'character.switchTo', ['birch']), /unavailable/);
  click();
  regions();
  h.call('/console', 'window.close', [first]);
  assert.ok(h.desktop.consoleOpen);
  h.call('/console', 'window.setContentSize', [{ width: 310, height: 240 }]);
  win.emit('blur');
  t.mock.timers.tick(1000);
  assert.ok(!h.desktop.consoleOpen, 'no click followed: another app took the keyboard');
  click();
  regions();
  h.call('/console', 'window.setContentSize', [{ width: 310, height: 240 }]);
  cursor = { x: 10, y: 10 };
  win.emit('blur');
  assert.ok(!h.desktop.consoleOpen);
  h.done();
});

test('an error card reaches the screen and the next tray click retries a failed console', () => {
  const h = setup();
  h.desktop.start();
  const click = () => h.desktop.toggleConsole({ x: 100, y: 950, w: 30, h: 30 });
  click();
  const failed = h.windows.get('/console');
  h.call('/console', 'window.setContentSize', [{ width: 420, height: 60, failed: true }]);
  h.call('/console', 'window.setInteractiveRegions', [[{ x: 8, y: 8, width: 400, height: 40 }]]);
  assert.ok(h.calls.includes('show /console'));
  click();
  const retry = h.windows.get('/console');
  assert.notEqual(retry, failed);
  assert.ok(h.desktop.consoleOpen);
  h.contents.get('/console')!.emit('did-fail-load', {}, -6, 'load failed', '', true);
  click();
  assert.notEqual(h.windows.get('/console'), retry);
  assert.ok(h.desktop.consoleOpen);
  h.call('/console', 'window.setContentSize', [{ width: 340, height: 300 }]);
  h.call('/console', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 340, height: 300 }]]);
  click();
  assert.ok(!h.desktop.consoleOpen);
  h.done();
});

test('a console that never showed is loaded again: at once when its page crashed, by a later tray click when it hung', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const h = setup();
  h.desktop.start();
  const click = () => h.desktop.toggleConsole({ x: 100, y: 950, w: 30, h: 30 });
  const show = () => {
    h.call('/console', 'window.setContentSize', [{ width: 340, height: 300 }]);
    h.call('/console', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 340, height: 300 }]]);
  };
  click();
  const hung = h.windows.get('/console');
  now = 20_000;
  click();
  assert.notEqual(h.windows.get('/console'), hung);
  h.contents.get('/console')!.emit('render-process-gone', {}, { reason: 'crashed' });
  show();
  assert.ok(h.calls.includes('show /console'), 'the page loaded in place of a crashed one shows what was asked for');
  click();
  assert.ok(!h.desktop.consoleOpen);
  click();
  show();
  h.contents.get('/console')!.emit('render-process-gone', {}, { reason: 'crashed' });
  h.calls.length = 0;
  show();
  assert.ok(!h.calls.includes('show /console'), 'one that crashed after it showed stays closed');
  h.done();
});

test('a delayed global press cannot dismiss the panel it opened, but the next outside press can', () => {
  let clock = 1;
  const mouse = new MouseDowns({ helper: { request: async () => ok({ watching: true }) },
    fromHelper: (p) => p, inputTime: () => clock, log() {} });
  const h = setup({ mouseDowns: (press) => mouse.on(press) });
  h.desktop.start();
  const down = (at: number) => mouse.event('input.activity', { kind: 'mouse_down', button: 1, x: 0, y: 0, own: true, at });
  const open = () => h.desktop.openWheel({ x: 700, y: 500 }, true);
  open();
  down(0.99); // The renderer won the race. The page has not yet sent its regions.
  assert.ok(h.desktop.wheelOpen);
  clock = 2;
  open();
  down(2); // A second opening in the same OS tick as its press.
  assert.ok(h.desktop.wheelOpen);
  down(2.001);
  assert.ok(!h.desktop.wheelOpen);
  down(3); // Global input reached the shell before the console opened.
  clock = 3;
  h.desktop.openConsole(null);
  down(3.001);
  assert.ok(!h.desktop.consoleOpen);
  h.done();
});

test('The wheel a held right press opened gets its moves and release in its page\'s CSS px; one a click opened gets none', () => {
  const h = setup();
  h.desktop.start();
  h.desktop.open();
  const commands = h.watch('/cmd', 'desktop.onCommand') as Record<string, unknown>[];
  h.call('/cmd', 'window.setContentSize', [{ width: 520, height: 520 }]);
  h.desktop.openWheel({ x: 700, y: 500 }, true);
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 520, height: 520 }]]);
  const b = h.bounds.get('/cmd')!;
  // The fake toDip puts a placement point at y 1000 − y.
  h.desktop.ringPointer('move', { x: 720, y: 480 });
  assert.deepEqual(commands.at(-1), { kind: 'ringPointer', phase: 'move', x: 720 - b.x, y: 520 - b.y });
  h.desktop.ringPointer('up', { x: 730, y: 470 });
  const up = commands.at(-1)!;
  assert.deepEqual({ ...up, ms: 0 }, { kind: 'ringPointer', phase: 'up', x: 730 - b.x, y: 530 - b.y, ms: 0 });
  assert.ok(typeof up.ms === 'number' && up.ms >= 0, `${up.ms}`);
  const after = commands.length;
  h.desktop.ringPointer('move', { x: 740, y: 460 });
  assert.equal(commands.length, after, 'the press is over');
  h.desktop.openWheel({ x: 700, y: 500 });
  const clicked = commands.length;
  h.desktop.ringPointer('move', { x: 720, y: 480 });
  h.desktop.ringPointer('up', { x: 720, y: 480 });
  assert.equal(commands.length, clicked);
  h.done();
});

test('the wheel switches her only while it shows', () => {
  const h = setup();
  h.desktop.start();
  h.desktop.openWheel({ x: 700, y: 500 });
  h.desktop.openWheel({ x: 700, y: 500 });
  assert.throws(() => h.call('/cmd', 'character.switchTo', ['birch']), /unavailable/);
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 300, height: 300 }]]);
  h.call('/cmd', 'window.setContentSize', [{ width: 300, height: 300 }]);
  h.call('/cmd', 'character.switchTo', ['birch']);
  assert.equal(h.calls.at(-1), 'switch birch');
  h.call('/cmd', 'window.close', [1]);
  assert.ok(h.desktop.wheelOpen, 'the close of the wheel before it');
  h.call('/cmd', 'window.close', [2]);
  assert.ok(!h.desktop.wheelOpen);
  assert.throws(() => h.call('/cmd', 'character.switchTo', ['birch']), /unavailable/);
  h.done();
});

test('the first line that opens a cold bubble arrives when its page subscribes', () => {
  const listeners = new Set<(e: StreamEvent) => void>();
  const h = setup({ feed: { subscribe: (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } } });
  try {
    h.desktop.start();
    const send = (event: string, data: string) => { for (const listener of listeners) listener({ id: null, event, data }); };
    send('turn_accepted', '{"line_id":"first","side":false}');
    send('line', '{"line_id":"first","text_delta":"one"}');
    const lines = h.watch('/bubble', 'feed.subscribe');
    assert.deepEqual(lines, [{ line_id: 'first', side: false }, { line_id: 'first', text_delta: 'one' }]);
    send('line', '{"line_id":"first","text_delta":"two"}');
    assert.deepEqual(lines.at(-1), { line_id: 'first', text_delta: 'two' });
  } finally {
    h.done();
  }
});

test('a loading bubble replays no line of a conversation deleted meanwhile and keeps a run that waits for the user; neither wakes it', () => {
  const listeners = new Set<(e: StreamEvent) => void>();
  const kinds: string[] = [];
  const h = setup({ makeWindow: (kind) => kinds.push(kind), feed: { subscribe: (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } } });
  try {
    h.desktop.start();
    const send = (event: string, data: string) => { for (const listener of listeners) listener({ id: null, event, data }); };
    send('conversation', '{"action":"deleted","conversation_id":"c0"}');
    send('agent_run', '{"phase":"waiting_user","work_kind":"foreground","run_id":"r0"}');
    assert.deepEqual(kinds.filter((k) => k === 'bubble'), [], 'no line, no bubble');
    send('turn_accepted', '{"line_id":"a","side":false,"conversation_id":"c1"}');
    send('line', '{"line_id":"a","text_delta":"已删的话","conversation_id":"c1"}');
    send('line', '{"line_id":"b","text_delta":"留下的话","conversation_id":"c2"}');
    send('conversation', '{"action":"deleted","conversation_id":"c1"}');
    send('agent_run', '{"phase":"waiting_user","work_kind":"foreground","run_id":"b"}');
    assert.deepEqual(h.watch('/bubble', 'feed.subscribe'), [
      { line_id: 'b', text_delta: '留下的话', conversation_id: 'c2' },
      { action: 'deleted', conversation_id: 'c1' },
      { phase: 'waiting_user', work_kind: 'foreground', run_id: 'b' },
    ]);
  } finally {
    h.done();
  }
});

test('a feed that starts over drops queued and in-flight unread words while a loading bubble still gets the next line', async () => {
  const listeners = new Set<(e: StreamEvent) => void>();
  let finish!: (text: string, topic?: string, kind?: string) => void;
  const h = setup({
    feed: { subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    } },
    request: async (_method, path) => path !== '/desktop/inbox/unread/open' ? { status: 503, body: '{}' }
      : new Promise((resolve) => { finish = (text, conversation_id, kind = 'line') => resolve({ status: 200, body: JSON.stringify({ item: { kind, id: 'a', text, conversation_id } }) }); }),
  });
  try {
    h.desktop.start();
    h.desktop.open();
    const send = (event: string, data: string) => { for (const listener of listeners) listener({ id: null, event, data }); };
    send('line', '{"line_id":"a","text_delta":"旧话题"}');
    await h.call('/cmd', 'desktop.action', ['openUnread']);
    finish('已排队');
    await settle();
    await h.call('/cmd', 'desktop.action', ['openUnread']);
    send('reset', '{}');
    finish('刚返回');
    await settle();
    await h.call('/cmd', 'desktop.action', ['openUnread']);
    finish('想到一件事', undefined, 'thought');
    await settle();
    send('conversation', '{"action":"deleted","conversation_id":"thoughts"}');
    send('line', '{"line_id":"b","text_delta":"新话题"}');
    const commands = h.watch('/bubble', 'desktop.onCommand');
    assert.deepEqual(commands, []);
    assert.deepEqual(h.watch('/bubble', 'feed.subscribe'), [
      { action: 'deleted', conversation_id: 'thoughts' }, { line_id: 'b', text_delta: '新话题' },
    ]);
    for (const topic of ['gone', 'kept']) {
      await h.call('/cmd', 'desktop.action', ['openUnread']);
      send('conversation', '{"action":"deleted","conversation_id":"gone"}');
      finish('同一句', topic);
      await settle();
    }
    assert.deepEqual(commands, [{ kind: 'reopen', item: { kind: 'line', id: 'a', text: '同一句', conversation_id: 'kept' } }]);
    for (const topic of ['thoughts', 'gone']) {
      await h.call('/cmd', 'desktop.action', ['openUnread']);
      send('conversation', JSON.stringify({ action: 'deleted', conversation_id: topic }));
      finish('想到一件事', undefined, 'thought');
      await settle();
    }
    assert.deepEqual(commands.slice(1), [{ kind: 'reopen', item: { kind: 'thought', id: 'a', text: '想到一件事' } }]);
  } finally {
    h.done();
  }
});

test('a push of cards the bubble already had does not load a reaped bubble again; a new card or one brought back does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  const pending = [pendingApproval('a1')];
  let hidden = false;
  const agentd = approvalsAgentd(pending);
  const h = setup({ makeWindow: (kind) => kinds.push(kind), request: agentd.request, feed: agentd.feed, hidden: () => hidden });
  const bubbles = () => kinds.filter((k) => k === 'bubble').length;
  /** 12 s pass while she is hidden: the hidden bubble is reaped. */
  const reap = () => {
    hidden = true;
    t.mock.timers.tick(12_001);
    hidden = false;
  };
  try {
    h.desktop.start();
    h.desktop.agentd(true);
    h.desktop.source.onPush(['a']);
    assert.equal(bubbles(), 1);
    reap();
    h.desktop.source.onPush(['a']);
    assert.equal(bubbles(), 1, 'nothing new to show');
    h.desktop.source.onPush(['a', 'b']);
    assert.equal(bubbles(), 2, 'a new card');
    await agentd.reread();
    const id = (h.desktop.source.snapshot().cards[0] as { id: string }).id;
    // The page folded it at agentd.
    pending[0] = { ...pending[0], collapsed: true };
    await agentd.reread();
    reap();
    h.desktop.source.onPush([id]);
    assert.equal(bubbles(), 2, 'a card put away');
    pending.push(pendingApproval('a2'));
    await agentd.reread();
    assert.equal(bubbles(), 3, 'a newer approval after one put away');
  } finally {
    h.done();
  }
});

test('the menu counts requests from before the first feed connection and collaboration steps even while hidden', async () => {
  let live = { on: true, pending: 0 }, hidden = false, running = false;
  const got = new Set<(e: { event: string; id: null; data: string }) => void>(), counts: number[] = [];
  const h = setup({ hidden: () => hidden, state: () => ({ live, showPresence: 'off' }),
    request: async (_, path) => {
      if (!running) throw new Error('agentd not ready');
      return { status: 200, body: path === '/stack' ? '{"cards":[],"notes":[]}' : '{"role":{},"pending":{"waiting":1}}' };
    },
    feed: { subscribe: (cb) => { got.add(cb); return () => got.delete(cb); } } });
  h.desktop.onWaiting = (n) => counts.push(n);
  h.desktop.start();
  await settle();
  running = true;
  h.desktop.agentd(true);
  for (const cb of got) cb({ event: 'stream', id: null, data: '{"latest_seq":1}' });
  await settle();
  assert.deepEqual(counts, [1], 'the first connection skipped the pending request');
  hidden = true;
  h.desktop.open();
  h.desktop.close();
  const states = h.watch('/cmd', 'desktop.onState') as { waiting: number }[];
  for (const cb of got) cb({ event: 'presence', id: null, data: JSON.stringify({ role: {}, pending: { waiting: 2 } }) });
  live = { on: true, pending: 1 };
  h.desktop.pushState();
  assert.deepEqual([counts, states.at(-1)!.waiting], [[1, 2, 3], 3]);
  h.desktop.agentd(false);
  assert.deepEqual(counts, [1, 2, 3, 1]);
  h.done();
});

test('what the talk key has to say, a failure and a dropped file open a bubble not loaded yet, unless she is hidden', () => {
  for (const hidden of [false, true]) for (const told of ['hint', 'failure', 'drop']) {
    const kinds: string[] = [], h = setup({ makeWindow: (kind) => kinds.push(kind), hidden: () => hidden });
    h.desktop.start();
    if (told === 'failure') h.desktop.source.addFailure('stand-in', 'damaged');
    else if (told === 'drop') h.desktop.source.addDrop([{ kind: 'text', text: '这段话' }], false);
    else h.desktop.source.setVoiceHint({ kind: 'downloadAsk', bytes: null, source: 'apple' });
    assert.equal(kinds.includes('bubble'), !hidden);
    h.done();
  }
});

test('a brief notice from agentd opens a bubble not loaded yet or reaped, unless she is hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const brief = (id: string) => ({ id, kind: 'notice', variant: 'brief', title: '[ci] done', at: Date.now(), presentation: { mode: 'card', system_note: false } });
  for (const hidden of [false, true]) {
    const kinds: string[] = [], cards: Record<string, unknown>[] = [brief('announce-1')], agentd = approvalsAgentd(cards);
    const h = setup({ makeWindow: (kind) => kinds.push(kind), request: agentd.request, feed: agentd.feed, hidden: () => hidden });
    h.desktop.start();
    h.desktop.agentd(true);
    await settle();
    assert.equal(kinds.includes('bubble'), !hidden, `initial hidden=${hidden}`);
    h.done();
  }
  let hidden = false;
  const kinds: string[] = [], cards: Record<string, unknown>[] = [], agentd = approvalsAgentd(cards);
  const h = setup({ makeWindow: (kind) => kinds.push(kind), request: agentd.request, feed: agentd.feed, hidden: () => hidden });
  h.desktop.start();
  h.desktop.agentd(true);
  h.desktop.source.onPush(['a']);
  assert.equal(kinds.filter((k) => k === 'bubble').length, 1);
  hidden = true;
  t.mock.timers.tick(12_001);
  hidden = false;
  cards.push(brief('announce-2'));
  await agentd.reread();
  assert.equal(kinds.filter((k) => k === 'bubble').length, 2, 'reaped bubble wakes for brief notice');
  h.done();
});

test('desktop.say: 附上当前窗口 names the window 屏幕识读 would read; a refused one sends nothing and says why', async () => {
  const said: unknown[] = [];
  let target: Awaited<ReturnType<DesktopOptions['lookTarget']>> = { title: 'notes.txt',
    window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } };
  const s = setup({ lookTarget: async () => target, request: async (_m, path, body) => {
    if (path !== '/say') return { status: 503, body: '{}' };
    said.push(body);
    return { status: 202, body: JSON.stringify({ line_id: 'l1' }) };
  } });
  s.desktop.start();
  s.desktop.open();
  const send = (attachWindow: boolean) => s.call('/cmd', 'desktop.say', [{ text: '这是什么', attachWindow }]);
  assert.deepEqual(await send(true), { ok: true, line: 'l1' });
  assert.deepEqual(said, [{ text: '这是什么', source: 'text', look: true,
    look_window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } }]);
  target = { why: 'blacklisted' };
  assert.deepEqual(await send(true), { ok: false, reason: 'rejected', detail: '前台窗口位于排除名单内' });
  assert.equal(said.length, 1);
  assert.deepEqual(await send(false), { ok: true, line: 'l1' });
  assert.deepEqual(said[1], { text: '这是什么', source: 'text' });
  s.done();
});

test('an action that failed while she is hidden is said by a notification, one that worked only in the bubble', () => {
  const h = setup({ hidden: () => true });
  h.desktop.start();
  h.desktop.open();
  h.call('/cmd', 'desktop.notice', ['隐藏失败：没有连接']);
  h.call('/cmd', 'desktop.notice', ['已停止', true]);
  assert.deepEqual([h.calls.filter((c) => c.startsWith('note ')), h.watch('/bubble', 'desktop.onCommand')],
    [['note 隐藏失败：没有连接'], [{ kind: 'notice', text: '已停止' }]]);
  h.done();
});

test('sharing starts only from the wheel while it shows', async () => {
  const h = setup();
  h.desktop.start();
  h.desktop.notice('开始');
  h.desktop.open();
  const share = (route: string) => h.call(route, 'desktop.action', ['collaborate', 'start']) as Promise<unknown>;
  await assert.rejects(share('/cmd'), 'no wheel');
  h.desktop.openWheel({ x: 700, y: 500 });
  await assert.rejects(share('/cmd'), 'the wheel does not show yet');
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 520, height: 520 }]]);
  await assert.rejects(share('/bubble'), 'another panel');
  assert.deepEqual(h.calls.filter((c) => c === 'collaborate'), []);
  await share('/cmd');
  assert.deepEqual(h.calls.filter((c) => c === 'collaborate'), ['collaborate']);
  h.done();
});

test('the release of the press that opened the wheel reaches a page that shows only after it', () => {
  const h = setup();
  h.desktop.start();
  const held = (at: { x: number; y: number }) => {
    h.desktop.openWheel({ x: 700, y: 500 }, true);
    h.desktop.ringPointer('up', at);
  };
  const show = () => {
    h.call('/cmd', 'window.setContentSize', [{ width: 520, height: 520 }]);
    const commands = h.watch('/cmd', 'desktop.onCommand') as Record<string, unknown>[];
    h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 520, height: 520 }]]);
    return commands.filter((c) => c.kind === 'ringPointer').map(({ ms: _, ...c }) => c);
  };
  held({ x: 730, y: 470 });
  const up = show(), b = h.bounds.get('/cmd')!;
  assert.deepEqual(up, [{ kind: 'ringPointer', phase: 'up', x: 730 - b.x, y: 530 - b.y }]);
  h.done();
});

test('agentd started again hears of a quick input that is open, and nothing of one that is not', () => {
  const posts: unknown[] = [];
  const h = setup({ request: async (_method, path, body) => {
    if (path === '/context/panel') posts.push(body);
    return { status: 503, body: '{}' };
  } });
  h.desktop.start();
  h.desktop.agentd(true);
  const id = h.desktop.openQuickInput();
  h.call('/bubble', 'window.setContentSize', [{ width: 300, height: 100 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 300, height: 100 }]]);
  const open = { panel: 'comm', open: true, side: 'left' };
  assert.deepEqual(posts.map((p) => ({ ...(p as object), side: 'left' })), [open]);
  h.desktop.agentd(false);
  h.desktop.agentd(true);
  assert.deepEqual(posts.map((p) => ({ ...(p as object), side: 'left' })), [open, open]);
  h.desktop.agentd(false);
  h.desktop.closeQuickInput(id);
  const told = posts.length;
  h.desktop.agentd(true);
  assert.equal(posts.length, told);
  h.done();
});

test('a message that comes in while the app quits opens no window', () => {
  const kinds: string[] = [];
  const h = setup({ makeWindow: (kind) => kinds.push(kind), unread: () => ({ count: 1, text: '' }) });
  h.desktop.start();
  h.desktop.stop();
  kinds.length = 0;
  h.desktop.inboxChanged();
  assert.deepEqual(kinds, []);
  h.done();
});

test('a wheel opened on a page loaded anew is not told of the hide before it, which would close it', () => {
  const h = setup();
  h.desktop.start();
  h.desktop.open();
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 520, height: 520 }]]);
  h.desktop.close();
  h.contents.get('/cmd')!.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  h.desktop.open();
  const page = h.page();
  assert.deepEqual((h.watch('/cmd', 'desktop.onCommand', page) as { kind: string }[]).map((c) => c.kind), ['open']);
  assert.deepEqual(h.watch('/cmd', 'window.onVisibility', page), []);
});

test('the wheel and the console open in the page process of the panels beside her, and still go after 10 minutes unused', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = setup();
  h.desktop.start();
  h.desktop.open();
  h.desktop.openConsole(null);
  h.desktop.closeConsole();
  assert.deepEqual(h.grouped, ['cmd', 'console']);
  const again = () => {
    h.desktop.open();
    h.desktop.openConsole(null);
    h.desktop.closeConsole();
    return h.grouped.filter((kind) => kind !== 'chip');
  };
  t.mock.timers.tick(10 * 60_000 - 1);
  assert.deepEqual(again(), ['cmd', 'console'], 'kept until then');
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(again(), ['cmd', 'console', 'cmd', 'console']);
});

for (const [whose, route] of [["the bubble's", '/bubble'], ["the wheel's own", '/cmd']] as const) {
  test(`after ${whose} page crashed 4 times in a minute the wheel and the console open at the first press`, async () => {
    const h = sharedSetup();
    h.desktop.start();
    h.desktop.bringToFront();
    await h.run();
    assert.ok(await h.shows('/console', () => h.desktop.toggleConsole(TRAY)));
    assert.ok(await h.shows('/cmd', () => h.desktop.open()));
    for (let i = 0; i < 4; i += 1) {
      h.crash(route);
      await h.run();
    }
    assert.equal(h.window(route), undefined, 'not loaded again by itself');
    assert.ok(await h.shows('/cmd', () => h.desktop.open()), 'wheel');
    assert.ok(await h.shows('/console', () => h.desktop.toggleConsole(TRAY)), 'console');
  });
}

for (const [name, route] of [['wheel', '/cmd'], ['console', '/console']] as const) {
  test(`while the shared page process hangs, a ${name} not loaded yet shows once that process is ended after 10 s`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = sharedSetup();
    h.desktop.start();
    h.desktop.bringToFront();
    await h.run();
    h.hang('/bubble');
    assert.ok(!await h.shows(route, () => { if (route === '/cmd') h.desktop.open(); else h.desktop.toggleConsole(TRAY); }));
    assert.ok(await h.shows(route, () => t.mock.timers.tick(10_000)));
    assert.ok(h.window('/bubble'), 'the bubble is loaded again too');
  });
}

for (const [name, route] of [['wheel', '/cmd'], ['console', '/console']] as const) {
  test(`a ${name} kept from an earlier use whose page hangs opens again 10 s after a press`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = sharedSetup(), wheel = route === '/cmd';
    const press = () => { if (wheel) h.desktop.open(); else h.desktop.toggleConsole(TRAY); };
    const close = () => { if (wheel) h.desktop.close(); else h.desktop.closeConsole(); };
    h.desktop.start();
    h.desktop.bringToFront();
    await h.run();
    assert.ok(await h.shows(route, press));
    close();
    h.hang('/bubble');
    assert.ok(!await h.shows(route, press));
    close();
    t.mock.timers.tick(10_000);
    await h.run();
    assert.ok(await h.shows(route, press));
  });
}

test('a crash while the console opens: a click after 10 s shows it and keeps the panels loaded since', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const h = sharedSetup();
  h.desktop.start();
  h.desktop.bringToFront();
  await h.run();
  h.desktop.toggleConsole(TRAY);
  await h.run();
  h.crash('/bubble');
  await h.run();
  const bubble = h.window('/bubble');
  now = 10_001;
  assert.ok(await h.shows('/console', () => h.desktop.toggleConsole(TRAY)));
  assert.equal(h.window('/bubble'), bubble);
});

test('a slow first load is not ended: with no press however long it takes, after a press for 10 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = sharedSetup();
  h.desktop.start();
  h.desktop.bringToFront();
  const bubble = h.window('/bubble');
  h.hang('/bubble');
  t.mock.timers.tick(60_000);
  h.desktop.open();
  t.mock.timers.tick(9_999);
  await h.run();
  h.hang('/bubble', false);
  assert.ok(await h.shows('/cmd', () => {}));
  t.mock.timers.tick(60_000);
  await h.run();
  assert.equal(h.window('/bubble'), bubble);
});
