// The desktop commands' global hot keys (src/main/hotkeys/shell.ts, GlobalHotkeys in src/common/desktop-hotkey.ts) wired as
// index.ts wires them, and the 屏幕识读 receipt. A fake globalShortcut, a fake platform
// helper and a fake agentd: no real hot key is registered and nothing reads the real system's windows or clipboard.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AttentionSample } from '../src/common/attention.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import type { CmdMode } from '../src/common/desktop-layout.ts';
import { type SelectionCommand } from '../src/common/desktop-hotkey.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { StackSource } from '../src/common/stack-source.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { lookReceipt, shellContext } from '../src/main/context/shell.ts';
import { shellHotkeys } from '../src/main/hotkeys/shell.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });

/** globalShortcut: refuses the accelerators in `refuse`, keeps each registered press. */
class Shortcut {
  calls: string[] = [];
  pressed = new Map<string, () => void>();
  refuse = new Set<string>();
  register = (accel: string, fn: () => void) => {
    this.calls.push(`register ${accel}`);
    if (this.refuse.has(accel)) return false;
    this.pressed.set(accel, fn);
    return true;
  };
  unregister = (accel: string) => {
    this.calls.push(`unregister ${accel}`);
    this.pressed.delete(accel);
  };
  press(accel: string) {
    const fn = this.pressed.get(accel);
    assert.ok(fn, `${accel} is not registered`);
    fn();
  }
}

const TEXTEDIT = { window_id: 640, pid: 702, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'notes.txt',
  app_name: 'TextEdit', app_id: 'com.apple.TextEdit' };
const CHROME = { ...TEXTEDIT, window_id: 88, pid: 900, title: 'News', app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
/** This shell's own main window. */
const MAIN = { ...TEXTEDIT, window_id: 12, pid: 4000, title: 'Agentic Complex', app_name: 'Agentic Complex', app_id: 'com.example.ac' };
const inFront = (w: typeof TEXTEDIT) => ({ pid: w.pid, name: w.app_name, app_id: w.app_id, window: w });

/** TextEdit's window 640 in front. */
function sample(): AttentionSample {
  return {
    ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null },
    frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false,
    cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null,
    frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null,
  };
}

function setup(o: { argv?: string[]; capturer?: boolean; settings?: Record<string, unknown>; desktop?: boolean; selected?: string | null; secure?: boolean; blacklist?: Record<string, unknown>;
  say?: { status: number; body: Record<string, unknown> }; front?: Record<string, unknown>; windows?: Record<string, unknown>[]; accessibility?: string; link?: boolean; talk?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hotkeys-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify(o.blacklist ?? { mode: 'deny' }));
  const shortcut = new Shortcut();
  const requests: string[] = [];
  const says: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const logs: string[] = [];
  const opened: (SelectionCommand | undefined)[] = [];
  const hidden: [boolean, string][] = [];
  const state = { hidden: false, desktop: o.desktop ?? true, clickThroughAll: false, cmdMode: null as CmdMode | null };
  const ring: string[] = [];
  const stack = new StackSource({ request: async () => ({ status: 404, body: '' }), avatarHidden: () => false,
    frontFullscreen: () => false, playSound: () => {} });
  const helper = {
    request: async (op: string): Promise<FakeAnswer> => {
      requests.push(op);
      if (op === 'attention.sample') return ok({ secure_input: o.secure ?? false, focus_clear: !(o.secure ?? false), front: o.front ?? { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit',
        window: { window_id: 640, pid: 702, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'notes.txt' } } });
      if (op === 'windows.list') return ok({ windows: o.windows ?? [TEXTEDIT] });
      if (op === 'permissions.status') return ok({ accessibility: o.accessibility ?? 'granted' });
      if (op === 'ax.selected_text') return ok({ text: o.selected === undefined ? 'selected words' : o.selected });
      if (op === 'clipboard.read') return ok({ items: [] });
      return { ok: false, error: { code: 'unsupported', message: '' } };
    },
  };
  // As AgentdClient, its methods need their object.
  const agentd: Pick<AgentdApi, 'json' | 'text'> = {
    async json(method, path, body) {
      const r = await this.text(method, path, body);
      return { status: r.status, body: JSON.parse(r.body) as Record<string, unknown> };
    },
    async text(_method, path, body) {
      assert.equal(this, agentd);
      requests.push(`POST ${path}`);
      if (path === '/say') says.push(body as Record<string, unknown>);
      const r = path === '/say' ? o.say ?? { status: 202, body: { line_id: 'line-1', command: 'look' } } : { status: 200, body: {} };
      return { status: r.status, body: JSON.stringify(r.body) };
    },
  };
  const context = shellContext({
    argv: o.argv ?? ['electron', '.'],
    helper, axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(dir, 'blacklist.json')),
    agentd,
    plan: () => new Set(['context', 'reading']),
    settings: () => o.settings ?? {}, attention: () => null, ownPids: () => [4000], log: (line) => logs.push(line),
    onLook: lookReceipt(() => (state.desktop ? { source: stack, notice: (text) => { notices.push(text); } } : null)),
    refreshAttention: () => {},
    clock: { now: () => 1_000, after: (_ms, fn) => { const t = setTimeout(fn, 0); return () => clearTimeout(t); } },
  });
  context?.update(sample());
  const hotkeys = shellHotkeys({
    argv: o.argv ?? ['electron', '.'], shortcut, settings: () => o.settings ?? {}, context: o.capturer === false ? null : context,
    avatarHidden: () => state.hidden,
    setHidden: (h, reason) => {
      hidden.push([h, reason]);
      state.hidden = h;
    },
    quickInput: () => (state.desktop ? (first) => opened.push(first) : null),
    clickThroughAll: o.link === false ? null : { on: () => state.clickThroughAll, set: (on) => { state.clickThroughAll = on; } },
    commandRing: () => (state.desktop ? {
      get cmdMode() { return state.cmdMode; },
      open: (mode) => { ring.push(`open ${mode}`); state.cmdMode = mode; },
      close: () => { ring.push('close'); state.cmdMode = null; },
    } : null),
    talk: o.talk ?? (() => {}),
    log: (line) => logs.push(line),
  });
  return { dir, shortcut, requests, says, notices, logs, opened, hidden, state, ring, stack, context, hotkeys,
    done: () => { hotkeys?.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test('hotkey_talk (按一下说话) has none by default and registers only while voice can record; a press taps, a save takes, a refusal is failed', () => {
  const none = setup();
  try {
    none.hotkeys!.talk(true);
    assert.ok(!none.shortcut.calls.some((c) => c.includes('Control+Alt+T')));
    assert.equal(none.shortcut.calls.length, 5, 'only the five desktop commands');
  } finally { none.done(); }
  let taps = 0;
  const s = setup({ settings: { hotkey_talk: 'control+option+t' }, talk: () => { taps += 1; } });
  try {
    assert.ok(!s.shortcut.calls.includes('register Control+Alt+T'), 'voice off at launch');
    s.hotkeys!.talk(true);
    assert.equal(s.shortcut.calls.at(-1), 'register Control+Alt+T');
    s.shortcut.press('Control+Alt+T');
    assert.equal(taps, 1);
    s.hotkeys!.talk(true);
    assert.equal(s.shortcut.calls.filter((c) => c === 'register Control+Alt+T').length, 1, 'once');
    s.hotkeys!.saved('hotkey_talk', 'control+option+y');
    assert.deepEqual(s.shortcut.calls.slice(-2), ['unregister Control+Alt+T', 'register Control+Alt+Y']);
    assert.ok(s.logs.includes('HOTKEY updated 8 control+option+y'));
    s.hotkeys!.talk(false);
    assert.equal(s.shortcut.calls.at(-1), 'unregister Control+Alt+Y');
    const calls = s.shortcut.calls.length;
    s.hotkeys!.saved('hotkey_talk', 'control+option+u');
    assert.equal(s.shortcut.calls.length, calls, 'voice off: the saved name waits');
    s.shortcut.refuse.add('Control+Alt+U');
    s.hotkeys!.talk(true);
    assert.deepEqual(s.hotkeys!.failed(), { hotkey_talk: 'control+option+u' });
    s.hotkeys!.talk(false);
    assert.deepEqual(s.hotkeys!.failed(), {}, 'off is no failure');
  } finally { s.done(); }
});

test('hotkey_click_through turns click-through all on and off as the hot key; without the avatar link it logs', () => {
  const s = setup();
  try {
    s.shortcut.press('Control+Alt+P');
    assert.equal(s.state.clickThroughAll, true);
    s.shortcut.press('Control+Alt+P');
    assert.equal(s.state.clickThroughAll, false);
    assert.deepEqual(s.logs.filter((l) => l.startsWith('CLICK_THROUGH')), ['CLICK_THROUGH on source=hotkey', 'CLICK_THROUGH off source=hotkey']);
  } finally { s.done(); }
  const bare = setup({ link: false });
  try {
    bare.shortcut.press('Control+Alt+P');
    assert.ok(bare.logs.includes('CLICK_THROUGH source=hotkey: no avatar link (config failed)'));
  } finally { bare.done(); }
});

test('hotkey_look with only 屏幕识读 on asks her about the window in front, by /say', async () => {
  const s = setup();
  try {
    s.shortcut.press('Control+Alt+L');
    await settle(30);
    assert.deepEqual(s.says, [{ text: '请查看当前窗口', source: 'text', look: true,
      look_window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } }]);
    assert.deepEqual(s.notices, []);
    assert.deepEqual(s.stack.snapshot().cards.map((c) => c.title), ['正在识读：notes.txt']);
  } finally { s.done(); }
});

test('hotkey_look that reads nothing says why on the desktop and asks her nothing', async () => {
  const shot = { share_screenshots: true };
  const cases: [Parameters<typeof setup>[0], string][] = [
    [{ secure: true }, '屏幕识读未完成：当前处于安全输入状态'],
    [{ front: { pid: 5, name: 'Finder', app_id: 'com.apple.finder', window: null } }, '屏幕识读未完成：未检测到有效前台窗口'],
    [{ blacklist: { mode: 'deny', bundle_ids: ['com.apple.TextEdit'] } }, '屏幕识读未完成：前台窗口位于排除名单内'],
    [{ accessibility: 'denied' }, '屏幕识读未完成：请授予「辅助功能」权限，或开启「附带截图」'],
    [{ front: inFront(CHROME), windows: [CHROME] }, '屏幕识读未完成：无法确认该浏览器窗口是否为无痕模式'],
  ];
  for (const [o, why] of cases) {
    const s = setup(o);
    try {
      s.shortcut.press('Control+Alt+L');
      await settle(30);
      assert.deepEqual([s.notices, s.says], [[why], []]);
    } finally { s.done(); }
  }
  const image = setup({ accessibility: 'denied', settings: shot });
  try {
    image.shortcut.press('Control+Alt+L');
    await settle(30);
    assert.deepEqual([image.notices, image.says.length], [[], 1], 'a picture stands in for the controls');
  } finally { image.done(); }
  const refused = setup({ say: { status: 503, body: { error: 'no_llm' } } });
  try {
    refused.shortcut.press('Control+Alt+L');
    await settle(30);
    assert.match(refused.notices[0]!, /^屏幕识读未完成：/);
    assert.equal(refused.stack.snapshot().cards.length, 0);
  } finally { refused.done(); }
});

test('a look from the main window reads the nearest window behind it and leaves the refusal to the page', async () => {
  const s = setup({ front: inFront(MAIN), windows: [MAIN, TEXTEDIT] });
  try {
    const r = await s.context!.look(true);
    assert.deepEqual(r, { kind: 'asked', lineId: 'line-1', title: 'notes.txt' });
    assert.equal((s.says[0]!.look_window as { window_id: number }).window_id, 640);
  } finally { s.done(); }
  const alone = setup({ front: inFront(MAIN), windows: [MAIN] });
  try {
    assert.deepEqual(await alone.context!.look(true), { kind: 'refused', why: 'no_focus' });
    assert.deepEqual(alone.notices, []);
  } finally { alone.done(); }
});

test('hotkey_selection opens 快速输入 with the read, the refusal or nothing; without the desktop panels nothing is read', async () => {
  const s = setup();
  try {
    s.shortcut.press('Control+Alt+S');
    await settle(30);
    assert.deepEqual(s.opened, [{ kind: 'selection', source: 'selection', text: 'selected words', app: 'TextEdit', truncated: false }]);
    assert.ok(s.logs.includes('SELECTION read source=selection chars=14 truncated=false'));
  } finally { s.done(); }
  const secure = setup({ secure: true });
  try {
    secure.shortcut.press('Control+Alt+S');
    await settle(30);
    assert.equal(secure.opened.length, 1);
    assert.equal(secure.opened[0]!.kind, 'selectionRefused');
    assert.ok(!secure.requests.includes('ax.selected_text'));
  } finally { secure.done(); }
  const empty = setup({ selected: null });
  try {
    empty.shortcut.press('Control+Alt+S');
    await settle(30);
    assert.deepEqual(empty.opened, [undefined]);
  } finally { empty.done(); }
  const bare = setup({ desktop: false });
  try {
    bare.shortcut.press('Control+Alt+S');
    await settle(30);
    assert.deepEqual(bare.opened, []);
    assert.deepEqual(bare.requests, []);
    assert.ok(bare.logs.includes('SELECTION no_web_desktop'));
  } finally { bare.done(); }
});

test('--no-attention (test and host runs) registers no hot key; without a capturer neither hotkey_look nor hotkey_selection registers', () => {
  const s = setup({ argv: ['electron', '.', '--no-attention'] });
  try {
    assert.equal(s.hotkeys, null);
    assert.deepEqual(s.shortcut.calls, []);
  } finally { s.done(); }
  const t = setup({ capturer: false });
  try {
    const shown = ['register Control+Alt+H', 'register Control+Alt+P', 'register Control+Alt+R'];
    assert.deepEqual(t.shortcut.calls, shown);
    t.hotkeys!.saved('hotkey_look', 'control+option+k');
    t.hotkeys!.saved('hotkey_selection', 'control+option+d');
    assert.deepEqual(t.shortcut.calls, shown);
  } finally { t.done(); }
});
