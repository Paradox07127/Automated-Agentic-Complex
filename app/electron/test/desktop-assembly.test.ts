// The desktop panels' assembly (src/main/desktop/assembly.ts) with a stand-in `electron` module, fake windows and a fake
// agentd: the 快速输入 hot key is not registered with `--no-attention` (as hotkeys/shell.ts); `pushState` sends
// `desktop.onState` at once, with the hover buttons' `dock`; `desktop.action`'s openStack and talk; the bubble's
// notice; the bubble's presentation for an approval; the hover buttons opening after a rest on her; a mouse down
// outside closes the wheel and the console.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { BrowserWindow, Rectangle } from 'electron';
import type { Handler } from '../src/common/bridge.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import { PageSession } from '../src/common/page.ts';
import { configStore } from '../src/main/config-store.ts';
import type { EventSource, StreamEvent } from '../src/common/page.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { settle } from './wait.ts';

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
  const contents = Object.assign(new EventEmitter(), { id, send() {}, isDestroyed: () => false });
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
  recent?: DesktopOptions['recent']; dockChanged?: () => void; ringOpened?: () => void; state?: () => Record<string, unknown>; body?: Rect;
  hidden?: () => boolean } = {}) {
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
    ...(o.systemPaused && { systemPaused: o.systemPaused }),
    ...(o.mouseDowns && { mouseDowns: o.mouseDowns }),
    ...(o.recent && { recent: o.recent }),
    ...(o.dockChanged && { dockChanged: o.dockChanged }),
    ...(o.ringOpened && { ringOpened: o.ringOpened }),
    register: (contents, page, ops) => {
      pages.set(routes.get(contents.id)!, { page, ops });
    },
    unregister: () => {},
    baseOps: new Map(),
    request: o.request ?? (async () => ({ status: 503, body: '{}' })),
    feed: o.feed ?? null,
    notify: () => ({ modes: { done: 'card', waiting: 'card', error: 'card', brief: 'card', reminder: 'card' }, systemNotifications: false }),
    sample: () => ({ now: performance.now() / 1000, body: o.body ?? { x: 600, y: 100, w: 200, h: 400 }, bodyAt: performance.now() / 1000, visual: null,
      placement: null, dragging: false }),
    avatarHidden: o.hidden ?? (() => false), frontFullscreen: () => false, figure: () => 'si/default',
    hover: () => ({ present: o.hovered === true, hovered: o.hovered === true, hints: true }),
    state: o.state ?? (() => ({ n: ++state })),
    actions: { look() {}, setHidden() {}, pauseObservation: async () => {}, resumeObservation: async () => {}, resetPosition() {},
      quit() {}, ...(o.talk && { talk: o.talk }) },
    ...(o.present === false ? {} : { present: (token: string, side: string, phase: string) => {
      presented.push(token);
      calls.push(`present ${token} ${side} ${phase}`);
      return true;
    } }),
    playSound() {}, confirm: async () => true,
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

/** A pending approval as agentd's `GET /approvals` lists it. */
function pendingApproval(id: string): Record<string, unknown> {
  return {
    request_id: id, generation: 1, display_session: 'own:c07a1b2c3d4e', source: 'claude', session_id: 's-1', agent_id: null,
    tool_name: 'Bash', tool_summary: 'rm -rf build', kind: 'tool', dispatch: null, summary_truncated: false, summary_length: 12,
    content_preview: null, cwd: '/repo', dangerous: false, danger_rule: null, options: ['allow', 'deny'], session_scope: null,
    status: 'pending', created_at: Date.now() / 1000, window_s: 55, seconds_left: 50,
  };
}

/** agentd answering `GET /approvals` with `pending` as it is at each read, and every other request as the default 503. */
function approvalsAgentd(pending: Record<string, unknown>[]): AgentdApi['text'] {
  return async (method, path) => (method === 'GET' && path === '/approvals'
    ? { status: 200, body: JSON.stringify({ approvals: pending }) } : { status: 503, body: '{}' });
}

test('--no-attention registers no 快速输入 hot key, at start or when it is saved; without it both register', () => {
  const quiet = setup(['--no-attention']);
  quiet.desktop.start();
  quiet.desktop.hotkeySaved('hotkey_quick_input', 'control+option+j');
  assert.deepEqual(shortcuts, []);
  quiet.done();
  const live = setup([]);
  live.desktop.start();
  live.desktop.hotkeySaved('hotkey_quick_input', 'control+option+j');
  assert.deepEqual(shortcuts, ['register Control+Alt+K', 'unregister Control+Alt+K', 'register Control+Alt+J']);
  live.done();
  assert.deepEqual(shortcuts.slice(3), ['unregister Control+Alt+J']);
});

test('the 快速输入 hot key at start is the one the shell\'s config cache holds', { skip: process.platform === 'win32' ? 'no file modes on Windows' : false }, () => {
  const h = setup([]);
  const path = join(h.dir, 'config.json');
  configStore.write(path, { hotkey_quick_input: 'control+option+m' });
  // Unreadable now, but unchanged since the write: only the cache can answer.
  chmodSync(path, 0);
  try {
    h.desktop.start();
    assert.deepEqual(shortcuts, ['register Control+Alt+M']);
  } finally {
    chmodSync(path, 0o600);
    configStore.invalidate(path);
    h.done();
  }
});

test('the 快速输入 hot key and desktop-offsets.json follow the config.json the shell passes, not --config', () => {
  // A packaged app's config.json is not the one `--config` (or its default) names.
  const decoy = mkdtempSync(join(tmpdir(), 'desktop-decoy-'));
  writeFileSync(join(decoy, 'config.json'), JSON.stringify({ hotkey_quick_input: 'control+option+p' }));
  const saved = JSON.stringify({ 'desktopPanelOffset.v3.dock': { side: 'left', gap: 12, along: 0.5 } });
  writeFileSync(join(decoy, 'desktop-offsets.json'), saved);
  const argv = process.argv;
  process.argv = [...argv, '--config', join(decoy, 'config.json')];
  try {
    const h = setup([]);
    writeFileSync(join(h.dir, 'desktop-offsets.json'), saved);
    h.desktop.start();
    h.desktop.resetOffsets();
    assert.deepEqual(shortcuts, ['register Control+Alt+K']);
    assert.deepEqual(JSON.parse(readFileSync(join(h.dir, 'desktop-offsets.json'), 'utf8')), {});
    assert.equal(readFileSync(join(decoy, 'desktop-offsets.json'), 'utf8'), saved);
    h.done();
  } finally {
    process.argv = argv;
    rmSync(decoy, { recursive: true, force: true });
  }
});

test('pushState sends desktop.onState now; notice and openStack reach desktop.onCommand; openSessions opens the sessions page', async () => {
  const h = setup(['--no-attention'], { request: approvalsAgentd([pendingApproval('a1')]) });
  h.desktop.start();
  const states = h.watchState();
  h.desktop.pushState();
  assert.deepEqual(states, [{ n: 1, dock: { open: false, side: 'right', compact: false }, unread: null }]);
  h.desktop.notice('角色在忙，等这一轮做完');
  const commands = h.watch('/bubble', 'desktop.onCommand');
  // 去处理 with no card says so in the bubble; with one the stack expands.
  assert.equal(await h.call('/bubble', 'desktop.action', ['openStack']), null);
  h.desktop.agentd(true);
  await h.desktop.source.refresh();
  assert.equal(await h.call('/bubble', 'desktop.action', ['openStack']), null);
  assert.deepEqual(commands, [{ kind: 'notice', text: '角色在忙，等这一轮做完' }, { kind: 'notice', text: '当前没有待处理事项' },
    { kind: 'expandStack' }]);
  h.done();
});

test('desktop.notice from the wheel page reaches the bubble as a notice command; a blank or overlong line is refused', async () => {
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.open('ring');
  assert.equal(await h.call('/cmd', 'desktop.notice', ['免打扰已开始 │ 14:30 恢复']), null);
  const commands = h.watch('/bubble', 'desktop.onCommand');
  assert.deepEqual(commands, [{ kind: 'notice', text: '免打扰已开始 │ 14:30 恢复' }]);
  for (const bad of ['', '  ', 'x'.repeat(201), 3]) await assert.rejects(async () => h.call('/cmd', 'desktop.notice', [bad]), /invalid_args/);
  assert.equal(commands.length, 1);
  h.done();
});

test('desktop.unread from the bubble starts the chip and counts in desktop.onState; openUnread reopens the newest in the bubble; a reply drops one', async () => {
  const h = setup(['--no-attention'], { request: async () => ({ status: 202, body: JSON.stringify({ line_id: 'u1', trace_id: 't1', generation: 1 }) }) });
  h.desktop.start();
  h.desktop.notice('开始');
  const states = h.watchState();
  const unread = () => (states.at(-1) as { unread: unknown }).unread;
  assert.equal(await h.call('/bubble', 'desktop.unread', [{ kind: 'line', id: 'l1', text: '第一句。' }]), null);
  assert.equal(await h.call('/bubble', 'desktop.unread', [{ kind: 'thought', id: 't2', text: '想到一件事。' }]), null);
  assert.deepEqual(unread(), { count: 2, text: '想到一件事。' });
  assert.deepEqual(h.watch('/chip', 'desktop.onState').map((s) => (s as { unread: unknown }).unread), [{ count: 2, text: '想到一件事。' }]);
  const commands = h.watch('/bubble', 'desktop.onCommand');
  assert.equal(await h.call('/chip', 'desktop.action', ['openUnread']), null);
  assert.deepEqual(commands.filter((c) => (c as { kind: string }).kind === 'reopen'), [{ kind: 'reopen', item: { kind: 'thought', id: 't2', text: '想到一件事。' } }]);
  assert.deepEqual(unread(), { count: 1, text: '第一句。' });
  assert.deepEqual(await h.call('/bubble', 'desktop.say', [{ text: '好', attachWindow: false, noMemory: false, replyTo: { kind: 'line', id: 'l1' } }]), { ok: true });
  assert.equal(unread(), null);
  assert.equal(await h.call('/chip', 'desktop.action', ['openUnread']), null);
  assert.equal(commands.filter((c) => (c as { kind: string }).kind === 'reopen').length, 1);
  await assert.rejects(async () => h.call('/bubble', 'desktop.unread', [{ kind: 'card', id: 'c1', text: 'x' }]), /invalid_args/);
  h.done();
});

test('desktop.onRecent sends 最近消息 at start and on each change; the console opens one and marks all read through the shell', async () => {
  const rows = [{ id: 'announce-2', text: '周报已交付', time: '14:01', unread: true }];
  const calls: string[] = [];
  const h = setup(['--no-attention'], { recent: { rows: () => rows, open: (id) => calls.push(`open ${id}`), markAllRead: () => calls.push('markAllRead') } });
  h.desktop.start();
  h.desktop.openConsole(null);
  const got = h.watch('/console', 'desktop.onRecent');
  assert.deepEqual(got, [rows]);
  rows[0]!.unread = false;
  h.desktop.recentChanged();
  assert.deepEqual(got, [[{ ...rows[0], unread: true }], rows]);
  assert.equal(await h.call('/console', 'desktop.openAnnouncement', ['announce-2']), null);
  assert.equal(await h.call('/console', 'desktop.markAllRead', []), null);
  assert.deepEqual(calls, ['open announce-2', 'markAllRead']);
  await assert.rejects(async () => h.call('/console', 'desktop.openAnnouncement', [3]), /invalid_args/);
  h.done();
  const bare = setup(['--no-attention']);
  bare.desktop.start();
  bare.desktop.openConsole(null);
  assert.deepEqual(bare.watch('/console', 'desktop.onRecent'), [[]]);
  assert.throws(() => bare.call('/console', 'desktop.markAllRead', []), TypeError, 'no handler without 最近消息');
  bare.done();
});

test('stateSource replays the last desktop.onState to a page outside the panels (the first-run guide)', () => {
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.pushState();
  const got: unknown[] = [];
  h.desktop.stateSource.subscribe((e) => got.push(JSON.parse(e.data)), () => {});
  assert.deepEqual(got, [{ n: 1, dock: { open: false, side: 'right', compact: false }, unread: null }]);
  h.done();
});

test('resetOffsets (复位浮窗 in the menus) clears every panel\'s user offset, as desktop.action resetBoxes does', () => {
  const h = setup(['--no-attention']);
  const file = join(h.dir, 'desktop-offsets.json');
  const saved = { side: 'left', gap: 12, along: 0.5 };
  writeFileSync(file, JSON.stringify({ 'desktopPanelOffset.v3.dock': saved, 'desktopPanelOffset.v3.bubble': saved, other: 1 }));
  h.desktop.resetOffsets();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { other: 1 });
  h.done();
});

test('the chip panel loads #/chip, shows once its page reports its region and gets her anchor and desktop.onState', async () => {
  const h = setup(['--no-attention'], { request: async () => ({ status: 200, body: '{"role":{"state":"thinking"}}' }) });
  loaded.length = 0;
  h.desktop.start();
  await settle();
  assert.equal(loaded.at(-1), 'app://x/stack.html#/chip');
  const anchors = h.watch('/chip', 'window.onAnchor');
  const states = h.watch('/chip', 'desktop.onState');
  h.call('/chip', 'window.setContentSize', [{ width: 708, height: 246 }]);
  h.call('/chip', 'window.setInteractiveRegions', [[{ x: 330, y: 0, width: 48, height: 48 }]]);
  assert.ok(h.calls.includes('show /chip'));
  assert.deepEqual(anchors.map((a) => (a as Record<string, unknown>).panel), ['chip']);
  const received = states.length;
  h.desktop.pushState();
  assert.equal(states.length, received + 1);
  h.done();
});

test('an idle presence starts the chip once, and again after the hidden chip was reaped while she was hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  let feedListener: ((e: StreamEvent) => void) | null = null;
  const feed: EventSource = { subscribe: (onEvent) => {
    feedListener = onEvent;
    return () => { feedListener = null; };
  } };
  const idle = JSON.stringify({ role: { state: 'idle', body: { activity: 'idle', mood: 'happy' } }, pending: {}, sessions: [] });
  let hidden = false;
  const h = setup(['--no-attention'], { feed, makeWindow: (kind) => kinds.push(kind), request: async () => ({ status: 200, body: idle }), hidden: () => hidden });
  h.desktop.start();
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip']);
  feedListener!({ event: 'presence', id: null, data: '{}' });
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip']);
  hidden = true;
  t.mock.timers.tick(12_001);
  hidden = false;
  feedListener!({ event: 'presence', id: null, data: '{}' });
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'chip'), ['chip', 'chip']);
  h.done();
});

test('a presence thought wakes the bubble once per thought id, not again after the idle bubble was reaped while she was hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  let feedListener: ((e: StreamEvent) => void) | null = null;
  const feed: EventSource = { subscribe: (onEvent) => {
    feedListener = onEvent;
    return () => { feedListener = null; };
  } };
  let thought = 't1';
  const presence = () => JSON.stringify({ role: { state: 'idle', body: { activity: 'idle', mood: 'happy' } }, pending: {}, sessions: [],
    thought: { id: thought, text: '想到一件事。' } });
  let hidden = false;
  const h = setup(['--no-attention'], { feed, makeWindow: (kind) => kinds.push(kind), request: async () => ({ status: 200, body: presence() }), hidden: () => hidden });
  h.desktop.start();
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'bubble'), ['bubble']);
  hidden = true;
  t.mock.timers.tick(12_001);
  hidden = false;
  feedListener!({ event: 'presence', id: null, data: '{}' });
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'bubble'), ['bubble'], 'the same thought');
  thought = 't2';
  feedListener!({ event: 'presence', id: null, data: '{}' });
  await settle();
  assert.deepEqual(kinds.filter((k) => k === 'bubble'), ['bubble', 'bubble'], 'a new thought');
  h.done();
});

test('with 状态图标 off neither a presence nor an unread starts the chip; turned on it starts, turned off it closes', async () => {
  const kinds: string[] = [];
  let showPresence = false;
  const idle = JSON.stringify({ role: { state: 'idle', body: { activity: 'idle', mood: 'happy' } }, pending: {}, sessions: [] });
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), request: async () => ({ status: 200, body: idle }),
    state: () => ({ showPresence }) });
  h.desktop.start();
  h.desktop.pushState();
  await settle();
  h.desktop.notice('开始');
  assert.equal(await h.call('/bubble', 'desktop.unread', [{ kind: 'line', id: 'l1', text: '第一句。' }]), null);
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

test('on a 200 % display the page\'s reported size is the window\'s size in DIPs', async () => {
  // A placement space of physical pixels, as on Windows; a DIP is two of them.
  const h = setup(['--no-attention'], {
    request: async () => ({ status: 200, body: '{"role":{"state":"thinking"}}' }),
    toDip: (f) => ({ x: f.x / 2, y: (1964 - f.y - f.h) / 2, width: f.w / 2, height: f.h / 2 }),
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 3024, h: 1964 }, visibleFrame: { x: 0, y: 0, w: 3024, h: 1914 } }],
  });
  h.desktop.start();
  await settle();
  h.call('/chip', 'window.setContentSize', [{ width: 400, height: 36 }]);
  h.call('/chip', 'window.setInteractiveRegions', [[{ x: 182, y: 0, width: 36, height: 36 }]]);
  assert.ok(h.calls.includes('show /chip'));
  const b = h.bounds.get('/chip')!;
  assert.deepEqual([b.width, b.height], [400, 36]);
  h.done();
});

test('on a 200 % display her box under 200 pt keeps only the hover buttons\' keys', () => {
  // 300 physical pixels are 150 pt.
  const h = setup(['--no-attention'], {
    body: { x: 600, y: 100, w: 200, h: 300 },
    toDip: (f) => ({ x: f.x / 2, y: (1964 - f.y - f.h) / 2, width: f.w / 2, height: f.h / 2 }),
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 3024, h: 1964 }, visibleFrame: { x: 0, y: 0, w: 3024, h: 1914 } }],
  });
  h.desktop.start();
  const states = h.watchState() as { dock: { compact: boolean } }[];
  h.desktop.pushState();
  assert.equal(states.at(-1)?.dock.compact, true);
  h.done();
});

/** The bubble page showing its confirm card, as BubbleRoot reports it. */
const confirmCard = (h: { call: (route: string, op: string, args: unknown[]) => unknown }) => {
  h.call('/bubble', 'window.setContentSize', [{ width: 380, height: 200 }]);
  h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 16, y: 22, width: 348, height: 162 }]]);
};

test('A hidden bubble that gets an approval presents first and shows at her stroke', async () => {
  const h = setup(['--no-attention'], { request: approvalsAgentd([pendingApproval('a1')]) });
  h.desktop.start();
  h.desktop.agentd(true);
  await h.desktop.source.refresh();
  confirmCard(h);
  const token = presented.at(-1)!;
  assert.deepEqual(h.calls, [`present ${token} right open`]);
  h.desktop.stroke('another');
  assert.deepEqual(h.calls, [`present ${token} right open`]);
  h.desktop.stroke(token);
  assert.deepEqual(h.calls, [`present ${token} right open`, 'show /bubble']);
  h.done();
  // Without the link's present the bubble shows as before.
  const bare = setup(['--no-attention'], { present: false, request: approvalsAgentd([pendingApproval('a1')]) });
  bare.desktop.start();
  bare.desktop.agentd(true);
  await bare.desktop.source.refresh();
  confirmCard(bare);
  assert.deepEqual(bare.calls, ['show /bubble']);
  bare.done();
});

test('A bubble left with no approval closes her snap at the push', async () => {
  const h = setup(['--no-attention'], { request: approvalsAgentd([pendingApproval('a1')]) });
  h.desktop.start();
  h.desktop.agentd(true);
  await h.desktop.source.refresh();
  confirmCard(h);
  const token = presented.at(-1)!;
  h.desktop.stroke(token);
  h.calls.length = 0;
  h.desktop.source.onPush!([]);
  assert.deepEqual(h.calls, [`present ${token} right close`]);
  h.done();
});

test('the hover buttons open after a rest on her, go out in desktop.onState, and close with the wheel or a pick', async () => {
  const h = setup(['--no-attention'], { hovered: true });
  h.desktop.start();
  const states = h.watchState() as { dock: { open: boolean } }[];
  const open = () => states.at(-1)?.dock.open === true;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(open(), false, 'not yet at 150 ms');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(open(), true);
  h.desktop.open('ring');
  assert.equal(open(), false, 'the wheel takes over');
  h.desktop.close();
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(open(), true);
  assert.equal(await h.call('/dock', 'desktop.action', ['look']), null);
  assert.equal(open(), false, 'a pick closes them');
  h.done();
});

test('dockChanged hears each opening and closing of the hover buttons, which dockShown reads', async () => {
  const seen: boolean[] = [];
  const h = setup(['--no-attention'], { hovered: true, dockChanged: () => seen.push(h.desktop.dockShown) });
  h.desktop.start();
  assert.equal(h.desktop.dockShown, false);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(seen, [true]);
  assert.equal(await h.call('/dock', 'desktop.action', ['look']), null);
  assert.deepEqual(seen, [true, false], 'a pick closes them');
  h.done();
});

test('a bubble page that remounts while 快速输入 is open hears the open command again after the startup window', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.openQuickInput();
  t.mock.timers.tick(5000);
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), [{ kind: 'open', mode: 'input' }]);
  h.desktop.closeQuickInput();
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), []);
  h.done();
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

test('dockChanged hears 快速输入 opening and closing, and holdsWalks holds her while it is open', () => {
  const seen: boolean[] = [];
  const h = setup(['--no-attention'], { dockChanged: () => seen.push(h.desktop.holdsWalks) });
  h.desktop.start();
  h.desktop.openQuickInput();
  assert.deepEqual(seen, [true]);
  assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), [{ kind: 'open', mode: 'input' }]);
  h.desktop.openQuickInput();
  assert.deepEqual(seen, [true], 'an open one opened again changes nothing');
  h.desktop.closeQuickInput();
  assert.deepEqual(seen, [true, false]);
  assert.equal(h.desktop.holdsWalks, false);
  h.done();
});

test('the 通讯窗 posts one fact to agentd as it opens on a side of her and one as it closes', async () => {
  for (const [x, side] of [[600, 'right'], [1250, 'left']] as const) {
    const posts: unknown[] = [];
    const h = setup(['--no-attention'], { body: { x, y: 100, w: 200, h: 400 }, request: async (method, path, json) => {
      if (method === 'POST' && path === '/context/panel') posts.push(json);
      return { status: 204, body: '' };
    } });
    h.desktop.start();
    h.desktop.openQuickInput();
    h.call('/bubble', 'window.setContentSize', [{ width: 380, height: 200 }]);
    h.call('/bubble', 'window.setInteractiveRegions', [[{ x: 16, y: 22, width: 348, height: 162 }]]);
    await settle();
    assert.deepEqual(posts, [{ panel: 'comm', open: true, side }], `her box at ${x}`);
    h.desktop.closeQuickInput();
    h.desktop.closeQuickInput();
    assert.deepEqual(posts, [{ panel: 'comm', open: true, side }, { panel: 'comm', open: false, side }], `her box at ${x}`);
    h.done();
  }
});

test('The hover buttons do not open while she walks, and do once she stops', async () => {
  const h = setup(['--no-attention'], { hovered: true });
  h.desktop.setMoving(true);
  h.desktop.start();
  const states = h.watchState() as { dock: { open: boolean } }[];
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(states.at(-1)?.dock.open, false, 'walking');
  h.desktop.setMoving(false);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(states.at(-1)?.dock.open, true);
  h.done();
});

test('A wheel opened before its page listens reaches each of the page\'s command subscriptions; a closed one does not', () => {
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.openWheel({ x: 700, y: 500 });
  const first = h.watch('/cmd', 'desktop.onCommand') as Record<string, unknown>[];
  const second = h.watch('/cmd', 'desktop.onCommand') as Record<string, unknown>[];
  for (const got of [first, second]) assert.deepEqual(got.map((c) => [c.kind, c.mode]), [['open', 'ring']]);
  h.desktop.close();
  assert.deepEqual(h.watch('/cmd', 'desktop.onCommand'), []);
  h.done();
});

test('A console opened before its page listens reaches the page\'s command subscription; a closed one does not', () => {
  const h = setup(['--no-attention']);
  h.desktop.start();
  h.desktop.openConsole(null);
  const got = h.watch('/console', 'desktop.onCommand') as Record<string, unknown>[];
  assert.deepEqual(got.map((c) => c.kind), ['openConsole']);
  h.desktop.closeConsole();
  assert.deepEqual(h.watch('/console', 'desktop.onCommand'), []);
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

test('说话 on the hover buttons runs the push-to-talk port and keeps them while it records', async () => {
  const phases: string[] = [];
  const h = setup(['--no-attention'], { hovered: true, talk: (phase) => phases.push(phase) });
  h.desktop.start();
  const states = h.watchState() as { dock: { open: boolean } }[];
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(states.at(-1)?.dock.open, true);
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

/** A setup whose mouse downs `press` at `at` (placement space), with `route`'s centre given as a point there. */
function pressing() {
  let listener: (() => void) | null = null, at = { x: -500, y: -500 };
  const h = setup(['--no-attention'], { mouse: () => at, mouseDowns: (l) => {
    listener = l;
    return () => { listener = null; };
  } });
  const press = (p: { x: number; y: number }) => {
    at = p;
    listener?.();
  };
  const centre = (route: string) => {
    const b = h.bounds.get(route)!;
    return { x: b.x + b.width / 2, y: 1000 - b.y - b.height / 2 };
  };
  return { ...h, press, centre, listening: () => listener !== null };
}

/** The command layer opened in `mode` and its page's regions in, so its panel shows and is placed. */
function openCmd(h: ReturnType<typeof pressing>, mode: 'ring' | 'input') {
  h.desktop.open(mode);
  h.call('/cmd', 'window.setContentSize', [{ width: 300, height: 300 }]);
  h.call('/cmd', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 300, height: 300 }]]);
}

test('each wheel open reads agentd\'s state again for it; 快速输入 does not', () => {
  let read = 0;
  const h = setup(['--no-attention'], { ringOpened: () => { read += 1; } });
  h.desktop.start();
  h.desktop.open('ring');
  h.desktop.open('input');
  h.desktop.open('ring');
  assert.equal(read, 2);
  h.done();
});

test('a mouse down outside the wheel closes it, one in its panel does not; input stays', () => {
  const h = pressing();
  h.desktop.start();
  assert.equal(h.listening(), false);
  openCmd(h, 'ring');
  assert.equal(h.listening(), true);
  assert.ok(h.calls.includes('show /cmd'));
  h.press(h.centre('/cmd'));
  assert.equal(h.desktop.cmdMode, 'ring');
  h.press({ x: -500, y: -500 });
  assert.equal(h.desktop.cmdMode, null);
  openCmd(h, 'input');
  h.press({ x: -500, y: -500 });
  assert.equal(h.desktop.cmdMode, 'input');
  h.done();
  assert.equal(h.listening(), false);
});

test('a mouse down outside the console closes it; one in it, or on the menu bar button its click toggles, does not', () => {
  const h = pressing();
  h.desktop.start();
  const statusItem = { x: 900, y: 960, w: 30, h: 22 };
  // The console's first open waits for a content size its page did not have before.
  h.desktop.openConsole(statusItem);
  h.call('/console', 'window.setContentSize', [{ width: 360, height: 400 }]);
  h.call('/console', 'window.setInteractiveRegions', [[{ x: 0, y: 0, width: 360, height: 400 }]]);
  assert.ok(h.calls.includes('show /console'));
  h.press(h.centre('/console'));
  // On the button and above the console's panel, whose top is at y 972 here.
  h.press({ x: 910, y: 978 });
  assert.equal(h.desktop.consoleOpen, true);
  h.press({ x: -500, y: -500 });
  assert.equal(h.desktop.consoleOpen, false);
  h.done();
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
    assert.deepEqual([polls.size, got], [0, [{ n: 1 }, { n: 2 }, { n: 5 }]]);
    h.done();

    const bare = setup(['--no-attention'], { request });
    bare.desktop.start();
    await settle();
    assert.equal(polls.size, 1);
    [...polls.values()][0]!();
    await settle();
    bare.desktop.openQuickInput();
    assert.deepEqual([polls.size, bare.watch('/bubble', 'desktop.onPresence')], [1, [{ n: 7 }]]);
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

test('an unused bubble stays while she is on the desktop; 12 s after she hides it is destroyed, and can be opened again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  let hidden = false;
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), hidden: () => hidden });
  try {
    h.desktop.start();
    h.desktop.notice('first');
    assert.deepEqual(kinds, ['bubble']);
    t.mock.timers.tick(12_001);
    h.desktop.notice('again');
    assert.deepEqual(kinds, ['bubble'], 'kept while she is on the desktop');
    hidden = true;
    t.mock.timers.tick(12_001);
    hidden = false;
    h.desktop.notice('second');
    assert.deepEqual(kinds, ['bubble', 'bubble']);
    assert.deepEqual(h.watch('/bubble', 'desktop.onCommand'), [{ kind: 'notice', text: 'second' }]);
  } finally {
    h.done();
  }
});

test('a hidden wheel or console window is used again for 10 minutes and destroyed after', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind) });
  try {
    h.desktop.start();
    const openBoth = () => {
      h.desktop.openWheel({ x: 700, y: 500 });
      h.desktop.close();
      h.desktop.openConsole(null);
      h.desktop.closeConsole();
    };
    openBoth();
    assert.deepEqual(kinds, ['cmd', 'console']);
    t.mock.timers.tick(9 * 60_000);
    openBoth();
    assert.deepEqual(kinds, ['cmd', 'console'], 'reused after 9 minutes hidden');
    t.mock.timers.tick(10 * 60_000 + 1);
    openBoth();
    assert.deepEqual(kinds, ['cmd', 'console', 'cmd', 'console'], 'made anew after 10 minutes hidden');
  } finally {
    h.done();
  }
});

test('a push of cards the bubble already had does not load a reaped bubble again; a new card or one brought back does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kinds: string[] = [];
  const pending = [pendingApproval('a1')];
  let hidden = false;
  const h = setup(['--no-attention'], { makeWindow: (kind) => kinds.push(kind), request: approvalsAgentd(pending), hidden: () => hidden });
  const bubbles = () => kinds.filter((k) => k === 'bubble').length;
  /** 12 s pass while she is hidden: the hidden bubble is reaped. */
  const reap = () => {
    hidden = true;
    t.mock.timers.tick(12_001);
    hidden = false;
  };
  try {
    h.desktop.start();
    h.desktop.source.onPush(['a']);
    assert.equal(bubbles(), 1);
    reap();
    h.desktop.source.onPush(['a']);
    assert.equal(bubbles(), 1, 'nothing new to show');
    h.desktop.source.onPush(['a', 'b']);
    assert.equal(bubbles(), 2, 'a new card');
    await h.desktop.source.refresh();
    const id = (h.desktop.source.snapshot().cards[0] as { id: string }).id;
    h.call('/bubble', 'stack.collapse', [id]);
    reap();
    h.desktop.source.onPush([id]);
    assert.equal(bubbles(), 2, 'a card put away');
    pending.push(pendingApproval('a2'));
    await h.desktop.source.refresh();
    assert.equal(bubbles(), 3, 'a newer approval after one put away');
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

    // System pause via source.setSystemPaused stops the shared clock completely; unpause restarts it.
    paused = true;
    h.desktop.source.setSystemPaused(true);
    assert.equal(ticks.size, 0, 'clock stops during system pause even with panels shown');
    paused = false;
    h.desktop.source.setSystemPaused(false);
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
