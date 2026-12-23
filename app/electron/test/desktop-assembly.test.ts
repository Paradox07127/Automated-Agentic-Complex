// DesktopAssembly on fake windows and agentd covers hot keys, subscriptions, approvals, panel gestures and polling.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { BrowserWindow, Display, Rectangle } from 'electron';
import type { Handler } from '../src/common/bridge.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import { PageSession } from '../src/common/page.ts';
import type { EventSource, StreamEvent } from '../src/common/page.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { configStore } from '../src/main/config-store.ts';
import { dipRect, displayCache, placementSpace } from '../src/main/platform/screens.ts';
import { settle, until } from './wait.ts';

/** The tokens of the presents sent. */
const presented: string[] = [];
/** globalShortcut: records each call; nothing reaches the system. */
const shortcuts: string[] = [];
(globalThis as Record<string, unknown>).__desktopAssemblyElectron = {
  globalShortcut: { register: (accel: string) => { shortcuts.push(`register ${accel}`); return true; },
    unregister: (accel: string) => { shortcuts.push(`unregister ${accel}`); } },
  Notification: class { show() {} },
};
const STUB = 'const e = globalThis.__desktopAssemblyElectron; export const globalShortcut = e.globalShortcut; export const Notification = e.Notification;';
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron'
    ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true } : next(specifier, context)),
});
const { DesktopAssembly } = await import('../src/main/desktop/assembly.ts');
type DesktopOptions = import('../src/main/desktop/assembly.ts').DesktopOptions;
/** The URLs the fake windows loaded. */
const loaded: string[] = [];

/** `shown` gets `show <route>` at each showInactive and `hide <route>` at each hide, `moved` each setBounds. */
function fakeWindow(route: string, id: number, shown: (route: string) => void, moved: (route: string, b: Rectangle) => void) {
  const contents = Object.assign(new EventEmitter(), { id, send() {}, isDestroyed: () => false, setWindowOpenHandler() {} });
  let bounds = { x: 0, y: 0, width: 100, height: 100 };
  const events = new EventEmitter();
  return Object.assign(events, {
    webContents: contents, setFocusable() {}, loadURL: async (url: string) => { loaded.push(url); }, getBounds: () => bounds, isDestroyed: () => false,
    isFocused: () => false, showInactive() { shown(`show ${route}`); }, hide() { shown(`hide ${route}`); }, setIgnoreMouseEvents() {}, setOpacity() {}, focus() {},
    destroy() { events.emit('closed'); },
    setBounds(b: typeof bounds) { bounds = b; moved(route, b); },
  });
}

/** An assembly on fake windows with `extra` arguments until `done`, with config.json in a temporary support dir. */
function setup(extra: string[], o: { present?: boolean; request?: AgentdApi['text']; mouse?: () => { x: number; y: number };
  cursorDip?: () => { x: number; y: number }; clickThroughAll?: () => boolean; systemPaused?: () => boolean;
  mouseDowns?: (listener: () => void) => () => void; feed?: EventSource; makeWindow?: (kind: string) => void;
  toDip?: (f: Rect) => Rectangle; screens?: () => ScreenInfo[]; hovered?: boolean; talk?: (phase: 'start' | 'stop') => void;
  unread?: DesktopOptions['unread']; dockChanged?: () => void; ringOpened?: () => void; state?: () => Record<string, unknown>; body?: Rect;
  hidden?: () => boolean; lookTarget?: DesktopOptions['lookTarget'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-assembly-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ hotkey_quick_input: 'control+option+k' }));
  shortcuts.length = 0;
  const calls: string[] = [];
  /** Each panel's last bounds, in the fake DIP space. */
  const bounds = new Map<string, Rectangle>();
  let state = 0, id = 0;
  const routes = new Map<number, string>();
  const pages = new Map<string, { page: PageSession; ops: ReadonlyMap<string, Handler<PageSession>> }>();
  const makeWindow = (kind: string) => {
    o.makeWindow?.(kind);
    const next = ++id;
    routes.set(next, `/${kind}`);
    return fakeWindow(`/${kind}`, next, (line) => calls.push(line), (route, b) => bounds.set(route, b)) as unknown as BrowserWindow;
  };
  const desktop = new DesktopAssembly({
    configPath: join(dir, 'config.json'), argv: extra,
    makeWindow,
    // Each window made at once, as by a group with no window yet.
    group: { request: (kind, _url, take) => {
      take(makeWindow(kind), false);
      return () => {};
    }, opens: () => null },
    url: (route) => `app://x/stack.html#${route}`,
    toDip: o.toDip ?? ((f) => ({ x: f.x, y: 1000 - f.y - f.h, width: f.w, height: f.h })),
    screens: o.screens ?? (() => [{ id: 1, frame: { x: 0, y: 0, w: 1512, h: 982 }, visibleFrame: { x: 0, y: 0, w: 1512, h: 957 } }]),
    cursorDip: o.cursorDip ?? (() => ({ x: 0, y: 0 })), mouse: o.mouse ?? (() => ({ x: 0, y: 0 })), clickThroughAll: o.clickThroughAll ?? (() => false),
    systemPaused: o.systemPaused ?? (() => false),
    mouseDowns: o.mouseDowns ?? (() => () => {}),
    unread: o.unread ?? (() => null),
    dockChanged: o.dockChanged ?? (() => {}),
    ringOpened: o.ringOpened ?? (() => {}),
    notifier: { post: async () => true, withdraw() {} },
    covers: () => [], reserved: () => [], bust: () => null,
    guard: { origin: 'app://x', openExternal() {}, popUpMenu() {}, uiLog: join(dir, 'ui.log'), recordError() {} },
    register: (contents, page, ops) => {
      pages.set(routes.get(contents.id)!, { page, ops });
    },
    unregister: () => {},
    baseOps: new Map(),
    request: o.request ?? (async () => ({ status: 503, body: '{}' })),
    lookTarget: o.lookTarget ?? (async () => ({ why: 'no_focus' })),
    feed: o.feed ?? null,
    sample: () => ({ now: performance.now() / 1000, body: o.body ?? { x: 600, y: 100, w: 200, h: 400 }, bodyAt: performance.now() / 1000, visual: null,
      placement: null, dragging: false }),
    avatarHidden: o.hidden ?? (() => false), frontFullscreen: () => false, figure: () => 'si/default',
    hover: () => ({ present: o.hovered === true, hovered: o.hovered === true, hints: true }),
    state: o.state ?? (() => ({ n: ++state })),
    actions: { look() {}, setHidden() {}, pauseObservation: async () => {}, resumeObservation: async () => {}, resetPosition() {},
      quit() {}, ...(o.talk && { talk: o.talk }) },
    present: o.present === false ? () => false : (token, side, phase) => {
      presented.push(token);
      calls.push(`present ${token} ${side} ${phase}`);
      return true;
    },
    playSound() {},
    openMain: (route) => calls.push(`openMain ${route}`),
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
  const watchState = () => {
    const got: unknown[] = [];
    desktop.stateSource.subscribe((e) => got.push(JSON.parse(e.data)), () => {});
    return got;
  };
  const call = (route: string, op: string, args: unknown[]) => pages.get(route)!.ops.get(op)!(args, new PageSession(() => {}));
  const done = () => {
    if (!open.delete(done)) return;
    desktop.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  open.add(done);
  return { desktop, calls, bounds, page, watch, watchState, call, done, dir };
}

/** The assemblies a failed test left running: their timers would keep the test process alive. */
const open = new Set<() => void>();
afterEach(() => {
  for (const done of [...open]) done();
});

/** A pending approval's card as agentd's `GET /stack` lists it. */
function pendingApproval(id: string): Record<string, unknown> {
  return { id, kind: 'approval', at: Date.now(), item: { id, kind: 'approval', title: 'Bash: rm -rf build', generation: 1 }, session: 'task',
    task_id: null, presentation: { mode: 'card', system_note: false } };
}

/** agentd answering `GET /stack` with `pending` as it is at each read, and every other request as the default 503; its feed's
 *  `reread` has the stack read again. */
function approvalsAgentd(pending: Record<string, unknown>[]): { request: AgentdApi['text']; feed: EventSource; reread(): Promise<void> } {
  const reloads = new Set<() => void>();
  return {
    request: async (method, path) => (method === 'GET' && path === '/stack'
      ? { status: 200, body: JSON.stringify({ cards: pending, history: [], pending_count: pending.length, notes: [], now: 0 }) } : { status: 503, body: '{}' }),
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

test('the 快速输入 hot key at start is the one the shell\'s config cache holds', (t) => {
  const h = setup([]);
  const path = join(h.dir, 'config.json');
  configStore.update(path, () => ({ hotkey_quick_input: 'control+option+m' }));
  // Unreadable now, but unchanged since the write: only the cache can answer.
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    if (args[0] === path) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return read(...args);
  }) as typeof read);
  syncBuiltinESMExports();
  try {
    h.desktop.start();
    assert.deepEqual(shortcuts, ['register Control+Alt+M']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    h.done();
  }
});

test('agentd\'s 未读 counts in desktop.onState and starts the chip; openUnread reopens in the bubble the item agentd hands back', async () => {
  let unread: { count: number; text: string } | null = null;
  let item: unknown = { kind: 'thought', id: 't2', text: '想到一件事。' };
  const posts: string[] = [];
  const h = setup(['--no-attention'], { unread: () => unread, request: async (method, path) => {
    posts.push(`${method} ${path}`);
    return path === '/desktop/inbox/unread/open' ? { status: 200, body: JSON.stringify({ item }) } : { status: 503, body: '{}' };
  } });
  h.desktop.start();
  h.desktop.notice('开始');
  const states = h.watchState();
  unread = { count: 2, text: '想到一件事。' };
  h.desktop.inboxChanged();
  assert.deepEqual((states.at(-1) as { unread: unknown }).unread, { count: 2, text: '想到一件事。' });
  assert.deepEqual(h.watch('/chip', 'desktop.onState').map((s) => (s as { unread: unknown }).unread), [{ count: 2, text: '想到一件事。' }]);
  const commands = h.watch('/bubble', 'desktop.onCommand');
  const reopened = () => commands.filter((c) => (c as { kind: string }).kind === 'reopen');
  assert.equal(await h.call('/chip', 'desktop.action', ['openUnread']), null);
  await settle();
  assert.deepEqual(reopened(), [{ kind: 'reopen', item: { kind: 'thought', id: 't2', text: '想到一件事。' } }]);
  item = null;
  assert.equal(await h.call('/chip', 'desktop.action', ['openUnread']), null);
  await settle();
  assert.equal(reopened().length, 1);
  assert.deepEqual(posts.filter((p) => p.includes('/desktop/inbox')), ['POST /desktop/inbox/unread/open', 'POST /desktop/inbox/unread/open']);
  h.done();
});

test('with 状态图标 off neither a presence nor an unread starts the chip; turned on it starts, turned off it closes', async () => {
  const kinds: string[] = [];
  let showPresence = false;
  const idle = JSON.stringify({ role: { state: 'idle', body: { activity: 'idle', mood: 'happy' } }, pending: {}, sessions: [] });
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), request: async () => ({ status: 200, body: idle }),
    state: () => ({ showPresence }), unread: () => ({ count: 1, text: '第一句。' }) });
  h.desktop.start();
  h.desktop.pushState();
  await settle();
  h.desktop.notice('开始');
  h.desktop.inboxChanged();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), []);
  showPresence = true;
  h.desktop.pushState();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip']);
  showPresence = false;
  h.desktop.pushState();
  showPresence = true;
  h.desktop.pushState();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip', 'chip'], 'the chip closed while off, so on loads it again');
  h.done();
});

/** The bubble page showing its confirm card, as BubbleRoot reports it. */
const confirmCard = (h: { call: (route: string, op: string, args: unknown[]) => unknown }) => {
  h.call('/bubble', 'window.setContentSize', [{ width: 380, height: 200 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 16, y: 22, width: 348, height: 162 }]]);
};

test('A hidden bubble that gets an approval presents first and shows at her stroke', async () => {
  const agentd = approvalsAgentd([pendingApproval('a1')]);
  const h = setup(['--no-attention'], { request: agentd.request, feed: agentd.feed });
  h.desktop.start();
  h.desktop.agentd(true);
  await settle();
  confirmCard(h);
  const token = presented.at(-1)!;
  assert.deepEqual(h.calls, [`present ${token} right open`]);
  h.desktop.stroke('another');
  assert.deepEqual(h.calls, [`present ${token} right open`]);
  h.desktop.stroke(token);
  assert.deepEqual(h.calls, [`present ${token} right open`, 'show /bubble']);
  h.done();
  // Without the link's present the bubble shows as before.
  const bareAgentd = approvalsAgentd([pendingApproval('a1')]);
  const bare = setup(['--no-attention'], { present: false, request: bareAgentd.request, feed: bareAgentd.feed });
  bare.desktop.start();
  bare.desktop.agentd(true);
  await settle();
  confirmCard(bare);
  assert.deepEqual(bare.calls, ['show /bubble']);
  bare.done();
});

test('a cold bubble page that subscribes late still hears the command that woke it, and a later page does not', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = setup(['--no-attention']);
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

test('The wheel a held right press opened gets its moves and release in its page\'s CSS px; one a click opened gets none', () => {
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.open('ring');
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

test('hover buttons opened twice beside her on the left keep that side once placed, so a later open and close goes out once each', async () => {
  let x = 0;
  // Her body at the right edge: the hover buttons sit on her left.
  const o = { hovered: true, body: { x: 1300, y: 100, w: 200, h: 400 }, mouse: () => ({ x: (x += 1), y: 300 }) };
  const h = setup(['--no-attention'], o);
  h.desktop.start();
  const states = h.watchState() as { dock: { open: boolean; side: string } }[];
  const docks = () => states.map((s) => `${s.dock.open ? 'open' : 'closed'} ${s.dock.side}`);
  for (let round = 0; round < 2; round += 1) {
    o.hovered = true;
    assert.ok(await until(5, () => states.at(-1)?.dock.open === true));
    h.call('/dock', 'window.setContentSize', [{ width: 120, height: 160 }]);
    h.call('/dock', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 120, height: 160 }]]);
    await until(0.3, () => false);
    o.hovered = false;
    o.mouse = () => ({ x: 0, y: 0 });
    assert.ok(await until(5, () => states.at(-1)?.dock.open === false));
    h.call('/dock', 'window.close', []);
    await until(0.3, () => false);
    o.mouse = () => ({ x: (x += 1), y: 300 });
  }
  // Only the first open, before any placement, goes out on the right first.
  assert.deepEqual(docks(), ['closed right', 'open right', 'open left', 'closed left', 'open left', 'closed left']);
  h.done();
});

test('说话 on the hover buttons runs the push-to-talk port and keeps them while it records', async () => {
  const phases: string[] = [];
  const h = setup(['--no-attention'], { hovered: true, talk: (phase) => phases.push(phase) });
  h.desktop.start();
  const states = h.watchState() as { dock: { open: boolean } }[];
  assert.ok(await until(5, () => states.at(-1)?.dock.open === true));
  assert.equal(await h.call('/dock', 'desktop.action', ['talk', 'start']), null);
  assert.equal(states.at(-1)?.dock.open, true);
  assert.equal(await h.call('/dock', 'desktop.action', ['talk', 'stop']), null);
  assert.deepEqual(phases, ['start', 'stop']);
  h.done();
  // Without the port the page hears not_implemented.
  const bare = setup(['--no-attention']);
  bare.desktop.start();
  bare.desktop.open('ring');
  await assert.rejects(async () => bare.call('/cmd', 'desktop.action', ['talk', 'start']), /not_implemented|desktop.action talk/);
  bare.done();
});

test('the presence poll timer runs only while there is no feed or /desktop/presence fails; the panels get the same presence', async () => {
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  /** The live 10 s intervals, each with its callback. */
  const polls = new Map<unknown, () => void>();
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const t = realSet(fn, ms);
    if (ms === 10_000) polls.set(t, fn);
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t: ReturnType<typeof setInterval>) => {
    polls.delete(t);
    realClear(t);
  }) as typeof clearInterval;
  try {
    let status = 200, n = 0;
    const request: AgentdApi['text'] = async () => ({ status, body: JSON.stringify({ n: ++n }) });
    let feedListener: ((e: StreamEvent) => void) | null = null;
    const feed: EventSource = { subscribe: (onEvent) => {
      feedListener = onEvent;
      return () => { feedListener = null; };
    } };
    const h = setup(['--no-attention'], { feed, request });
    h.desktop.start();
    await settle();
    h.desktop.openQuickInput();
    const got = h.watch('/bubble', 'desktop.onPresence');
    assert.deepEqual([polls.size, got], [0, [{ n: 1 }]]);
    feedListener!({ event: 'presence', id: null, data: '{}' });
    await settle();
    assert.deepEqual([polls.size, got], [0, [{ n: 1 }, { n: 2 }]]);
    status = 503;
    feedListener!({ event: 'presence', id: null, data: '{}' });
    await settle();
    assert.equal(polls.size, 1);
    [...polls.values()][0]!();
    await settle();
    assert.equal(polls.size, 1);
    status = 200;
    [...polls.values()][0]!();
    await settle();
    // The failed reads push nothing; the panels end on the latest read.
    assert.deepEqual([polls.size, got.slice(0, 2), got.slice(2)], [0, [{ n: 1 }, { n: 2 }], [{ n }]]);
    h.done();

    const bare = setup(['--no-attention'], { request });
    bare.desktop.start();
    await settle();
    assert.equal(polls.size, 1);
    [...polls.values()][0]!();
    await settle();
    bare.desktop.openQuickInput();
    assert.deepEqual([polls.size, bare.watch('/bubble', 'desktop.onPresence')], [1, [{ n }]]);
    bare.done();
    assert.equal(polls.size, 0);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test('the first line that opens a cold bubble arrives when its page subscribes', () => {
  const listeners = new Set<(e: StreamEvent) => void>();
  const h = setup(['--no-attention'], { feed: { subscribe: (listener) => {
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
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), feed: { subscribe: (listener) => {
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

test('a line that comes while a thought or a notice is loading the bubble and chip arrives when their pages subscribe', async () => {
  const listeners = new Set<(e: StreamEvent) => void>();
  const feed: EventSource = { subscribe: (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } };
  const send = (data: string) => { for (const listener of listeners) listener({ id: null, event: 'line', data }); };
  const h = setup(['--no-attention'], { feed, request: async () => ({ status: 200, body: '{"thought":{"id":"t1"}}' }) });
  try {
    h.desktop.start();
    await settle();
    send('{"line_id":"thought","text_delta":"one"}');
    assert.deepEqual([h.watch('/bubble', 'feed.subscribe'), h.watch('/chip', 'feed.subscribe')],
      [[{ line_id: 'thought', text_delta: 'one' }], [{ line_id: 'thought', text_delta: 'one' }]]);
  } finally {
    h.done();
  }
  const n = setup(['--no-attention'], { feed });
  try {
    n.desktop.start();
    n.desktop.notice('开始');
    send('{"line_id":"notice","text_delta":"two"}');
    assert.deepEqual(n.watch('/bubble', 'feed.subscribe'), [{ line_id: 'notice', text_delta: 'two' }]);
  } finally {
    n.done();
  }
});

test('a push of cards the bubble already had does not load a reaped bubble again; a new card or one brought back does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  const pending = [pendingApproval('a1')];
  let hidden = false;
  const agentd = approvalsAgentd(pending);
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), request: agentd.request, feed: agentd.feed, hidden: () => hidden });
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

test('a reminder card loads the bubble that draws it, once she shows, and is not one of 去处理\'s cards', async () => {
  const kinds: string[] = [];
  const pending: Record<string, unknown>[] = [];
  const agentd = approvalsAgentd(pending);
  let hidden = true;
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), feed: agentd.feed, hidden: () => hidden,
    request: async (method, path, ...rest) => (path === '/desktop/presence' ? { status: 200, body: '{}' } : agentd.request(method, path, ...rest)) });
  const bubbles = () => kinds.filter((k) => k === 'bubble').length;
  try {
    h.desktop.start();
    h.desktop.agentd(true);
    await agentd.reread();
    const pushed: string[][] = [], push = h.desktop.source.onPush;
    h.desktop.source.onPush = (ids) => { pushed.push(ids); push(ids); };
    pending.push({ id: 'rem-1', kind: 'notice', variant: 'reminder', title: '开会', at: Date.now(), collapsed: true, presentation: { mode: 'card', system_note: false } });
    hidden = false;
    await agentd.reread();
    assert.equal(bubbles(), 0, 'one the user folded stays folded');
    hidden = true;
    pending.push({ id: 'announce-1', kind: 'notice', variant: 'reminder', title: '喝水', at: Date.now(), presentation: { mode: 'card', system_note: false } });
    await agentd.reread();
    assert.equal(bubbles(), 0);
    // An open console already reads presence, so showing her starts no new read.
    h.desktop.openConsole(null);
    await settle();
    hidden = false;
    h.desktop.pushState();
    await settle();
    assert.equal(bubbles(), 1);
    assert.ok(pushed.length > 0);
    assert.deepEqual(pushed.flat(), []);
  } finally {
    h.done();
  }
});

test('desktop assembly shares one 30 Hz clock across hover and panels, shares one cursorDip read per tick, and stops when hidden, paused, or hover-disabled', async () => {
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  const ticks = new Map<unknown, () => void>();
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const t = realSet(fn, ms);
    if (ms && ms < 100) ticks.set(t, fn);
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t: ReturnType<typeof setInterval>) => {
    ticks.delete(t);
    realClear(t);
  }) as typeof clearInterval;
  let hidden = false, paused = false, clickThrough = false, showHoverHints = true, cursorReads = 0;
  const h = setup(['--no-attention'], {
    hidden: () => hidden,
    systemPaused: () => paused,
    clickThroughAll: () => clickThrough,
    state: () => ({ showPresence: true, showHoverHints }),
    cursorDip: () => { cursorReads += 1; return { x: 10, y: 10 }; },
    request: async () => ({ status: 200, body: '{"role":{"state":"thinking"}}' }),
  });
  try {
    h.desktop.start();
    await settle();
    // Show two panels at once while hover is also active: still only ONE 30 Hz timer.
    h.call('/chip', 'window.setContentSize', [{ width: 200, height: 48 }]);
    h.call('/chip', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 48, height: 48 }]]);
    h.desktop.notice('hello');
    h.call('/bubble', 'window.setContentSize', [{ width: 300, height: 120 }]);
    h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 300, height: 120 }]]);
    assert.equal(ticks.size, 1, 'hover and visible panels share one 30 Hz timer');

    // One tick reads cursorDip once even though two panels are shown.
    cursorReads = 0;
    [...ticks.values()][0]!();
    assert.equal(cursorReads, 1, 'one shared cursorDip read across both shown panels');

    // A system pause stops the shared clock completely; unpause restarts it.
    paused = true;
    h.desktop.systemPausedChanged();
    assert.equal(ticks.size, 0, 'clock stops during system pause even with panels shown');
    paused = false;
    h.desktop.systemPausedChanged();
    assert.equal(ticks.size, 1, 'clock resumes when system pause ends');

    // Close both panels: timer stays running only while hover is active, and stops when hidden, clickThroughAll, or hoverHints off.
    h.call('/chip', 'window.close', []);
    h.call('/bubble', 'window.close', []);
    assert.equal(ticks.size, 1, 'hover alone keeps one timer');

    hidden = true;
    h.desktop.pushState();
    assert.equal(ticks.size, 0, 'avatar hidden with no open panels stops polling');

    hidden = false;
    h.desktop.pushState();
    assert.equal(ticks.size, 1);

    clickThrough = true;
    h.desktop.pushState();
    assert.equal(ticks.size, 0, 'clickThroughAll with no open panels stops hover polling');

    clickThrough = false;
    showHoverHints = false;
    h.desktop.pushState();
    assert.equal(ticks.size, 0, 'hover hints off with no open panels stops hover polling');

    showHoverHints = true;
    h.desktop.pushState();
    assert.equal(ticks.size, 1);

    h.desktop.setMoving(true);
    assert.equal(ticks.size, 0, 'walking with no open panels stops hover polling');
    h.desktop.setMoving(false);
    assert.equal(ticks.size, 1);
  } finally {
    h.done();
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
  assert.equal(ticks.size, 0);
});

test('Idle at 30 Hz with panels shown and hover on, a tick lists no displays; a display event has the next tick list them and place the panels on them', async () => {
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  const ticks = new Map<unknown, () => void>();
  /** Panel glides: their steps go at 60 Hz. */
  let glides = 0;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const t = realSet(fn, ms);
    if (ms === 1000 / 30) ticks.set(t, fn);
    if (ms === 1000 / 60) glides += 1;
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t: ReturnType<typeof setInterval>) => {
    ticks.delete(t);
    realClear(t);
  }) as typeof clearInterval;
  let all = 0, primary = 0;
  let display = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 } } as Display;
  const electronScreen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => { all += 1; return [display]; },
    getPrimaryDisplay: () => { primary += 1; return display; },
  });
  const space = placementSpace(electronScreen, 'mac');
  const h = setup(['--no-attention'], { screens: displayCache(space, electronScreen), toDip: dipRect(electronScreen, 'mac'),
    cursorDip: () => ({ x: 1400, y: 900 }), mouse: () => ({ x: 1400, y: 82 }),
    state: () => ({ showPresence: true, showHoverHints: true }), request: async () => ({ status: 200, body: '{"role":{"state":"thinking"}}' }) });
  try {
    h.desktop.start();
    await settle();
    h.call('/chip', 'window.setContentSize', [{ width: 200, height: 48 }]);
    h.call('/chip', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 48, height: 48 }]]);
    h.desktop.notice('hello');
    h.call('/bubble', 'window.setContentSize', [{ width: 300, height: 120 }]);
    h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 300, height: 120 }]]);
    assert.equal(ticks.size, 1);
    const tick = () => [...ticks.values()][0]!();
    for (let i = 0; i < 30; i += 1) tick();
    all = primary = 0;
    for (let i = 0; i < 60; i += 1) tick();
    console.log(`IDLE desktop per second: getAllDisplays ${all / 2}, getPrimaryDisplay ${primary / 2}`);
    assert.deepEqual([all, primary], [0, 0], 'no display listed while none changed');

    assert.deepEqual(h.bounds.get('/bubble'), { x: 752, y: 460, width: 300, height: 120 });
    const glided = glides;
    display = { ...display, bounds: { x: 0, y: 0, width: 1000, height: 982 }, workArea: { x: 0, y: 25, width: 1000, height: 957 } };
    electronScreen.emit('display-metrics-changed', {}, display, ['bounds', 'workArea']);
    tick();
    assert.equal(all, 1, 'listed once on the tick after the event');
    assert.ok(glides > glided, 'and the bubble, past the narrower display\'s edge, glides off it from that tick');
    for (const event of ['display-added', 'display-removed']) {
      all = 0;
      electronScreen.emit(event, {}, display);
      tick();
      assert.equal(all, 1, `listed again after ${event}`);
    }
  } finally {
    h.done();
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test('desktop.say: 附上当前窗口 names the window 屏幕识读 would read; a refused one sends nothing and says why', async () => {
  const said: unknown[] = [];
  let target: Awaited<ReturnType<DesktopOptions['lookTarget']>> = { title: 'notes.txt',
    window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } };
  const s = setup([], { lookTarget: async () => target, request: async (_m, path, body) => {
    if (path !== '/say') return { status: 503, body: '{}' };
    said.push(body);
    return { status: 202, body: JSON.stringify({ line_id: 'l1' }) };
  } });
  s.desktop.start();
  s.desktop.open('input');
  const send = (attachWindow: boolean) => s.call('/cmd', 'desktop.say', [{ text: '这是什么', attachWindow }]);
  assert.deepEqual(await send(true), { ok: true });
  assert.deepEqual(said, [{ text: '这是什么', source: 'text', look: true,
    look_window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } }]);
  target = { why: 'blacklisted' };
  assert.deepEqual(await send(true), { ok: false, reason: 'rejected', detail: '前台窗口位于排除名单内' });
  assert.equal(said.length, 1);
  assert.deepEqual(await send(false), { ok: true });
  assert.deepEqual(said[1], { text: '这是什么', source: 'text' });
  s.done();
});
