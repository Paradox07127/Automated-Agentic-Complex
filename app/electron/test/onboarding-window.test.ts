// The first-run guide's window (src/main/onboarding/window.ts); the guide's end (ops/onboarding.ts);
// push-to-talk's trial readout (common/push-to-talk.ts); `app.action('open_onboarding')`, `app.openQuickInput` and
// `app.info` / 复制诊断 (ops/app.ts). Fake windows, a fake helper and temporary
// directories: no window opens, no microphone or hot key is touched.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { type Handler, handle } from '../src/common/bridge.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import type { ServiceView } from '../src/common/runtime.ts';
import { type HelperAnswer, PushToTalk, type VoiceTrial } from '../src/common/push-to-talk.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { greetOnDesktop, onboardingWindow, type OnboardingDestination, playToEnd, windowOptions } from '../src/main/onboarding/window.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';
import { bundleBuild } from '../src/main/ops/app.ts';
import { coalescedRestart } from '../src/main/ops/supervisor.ts';
import { shellPlatform } from '../src/main/platform/index.ts';
import type { WebGuardPorts } from '../src/main/web-guard.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { settle } from './wait.ts';

const POSIX_MODES = process.platform === 'win32' ? 'a read-only config.json needs POSIX file modes' : false;
const sender = { mainFrame: true, origin: ORIGIN };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'onboarding-'));
}

/** A BrowserWindow with the calls the guide's window makes. */
function fakeWindow(id: number) {
  const calls: string[] = [];
  let openHandler: ((d: { url: string }) => { action: string }) | null = null;
  const contents = Object.assign(new EventEmitter(), { id, send() {}, isDestroyed: () => false, getURL: () => `${ORIGIN}/main.html#/onboarding`,
    setWindowOpenHandler(h: (d: { url: string }) => { action: string }) { openHandler = h; }, open: (url: string) => openHandler?.({ url }) });
  let minimized = false;
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    center: () => { calls.push('center'); },
    show: () => { calls.push('show'); },
    showInactive: () => { calls.push('showInactive'); },
    isMinimized: () => minimized,
    minimize: () => { minimized = true; },
    restore: () => { minimized = false; calls.push('restore'); },
    close: (): void => {
      calls.push('close');
      win.emit('closed');
    },
  });
  return { win, calls };
}

function guideSetup(o: { served?: boolean; ops?: boolean; activate?: boolean; config?: Record<string, unknown>; guard?: WebGuardPorts;
  workArea?: { width: number; height: number } } = {}) {
  const dir = tempDir();
  const configPath = join(dir, 'config.json');
  if (o.config) writeFileSync(configPath, JSON.stringify(o.config));
  const made: { options: BrowserWindowConstructorOptions; fake: ReturnType<typeof fakeWindow> }[] = [];
  const registered = new Map<number, ReadonlyMap<string, Handler<PageSession>>>();
  const opened: string[] = [];
  let guides = 0;
  const guide = onboardingWindow({
    configPath,
    makeWindow: (options) => {
      const fake = fakeWindow(made.length + 1);
      made.push({ options, fake });
      return fake.win as unknown as BrowserWindow;
    },
    served: () => o.served ?? true,
    workArea: () => o.workArea ?? { width: 1920, height: 1055 },
    ops: () => {
      if (o.ops === false) return null;
      guides += 1;
      return new Map([['onboarding.state', () => guides]]);
    },
    register: (contents, _page, ops) => registered.set(contents.id, ops),
    unregister: (id) => registered.delete(id),
    openMain: (route) => opened.push(route),
    activate: o.activate ?? false,
    ...(o.guard && { guard: o.guard }),
    log: () => {},
  });
  return { dir, guide, made, registered, opened, guides: () => guides };
}

test('a first run is config.json without onboarding_done true (OnboardingMarker.done)', () => {
  for (const [config, first] of [[undefined, true], [{}, true], [{ onboarding_done: false }, true], [{ onboarding_done: 'yes' }, true],
    [{ onboarding_done: true }, false]] as const) {
    const s = guideSetup({ config });
    assert.equal(s.guide.firstRun(), first, JSON.stringify(config));
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('begin opens main.html#/onboarding in a 1080×760 resizable, closable, miniaturizable window on the onboarding surface', () => {
  const s = guideSetup();
  try {
    s.guide.begin();
    assert.equal(s.made.length, 1);
    const { options, fake } = s.made[0]!;
    assert.deepEqual(options, windowOptions({ width: 1920, height: 1055 }, shellPlatform()));
    assert.equal(options.width, 1080);
    assert.equal(options.height, 760);
    assert.deepEqual(fake.calls, [`load ${ORIGIN}/main.html#/onboarding`, 'center']);
    assert.ok(s.registered.has(1), 'the page has the bridge');
    fake.win.emit('ready-to-show');
    assert.equal(fake.calls.at(-1), 'showInactive', 'a test instance does not take the focus');
    const title = { prevented: false, preventDefault() { this.prevented = true; } };
    fake.win.emit('page-title-updated', title);
    assert.ok(title.prevented, 'the window keeps its title');
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('on macOS the page draws up to the top edge, its top bar holding the traffic lights; Windows keeps the system frame', () => {
  const base = { width: 1080, height: 760, useContentSize: true, title: '首次设置向导', resizable: true, minWidth: 900, minHeight: 560,
    maximizable: false, fullscreenable: false, minimizable: true, closable: true, show: false };
  const area = { width: 1920, height: 1055 };
  assert.deepEqual(windowOptions(area, 'mac'), { ...base, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 17 } });
  assert.deepEqual(windowOptions(area, 'windows'), base);
});

test('Ctrl+W closes the guide on Windows, which shows no menu bar; on the Mac the app menu\'s Command+W closes it', () => {
  const real = process.platform;
  for (const platform of ['win32', 'darwin'] as const) {
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const { guide, made } = guideSetup();
      guide.begin();
      const { win, calls } = made[0]!.fake;
      let prevented = false;
      win.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } },
        { type: 'keyDown', key: 'w', control: true, alt: false, shift: false, meta: false });
      assert.deepEqual([calls.includes('close'), prevented], platform === 'win32' ? [true, true] : [false, false], platform);
    } finally {
      Object.defineProperty(process, 'platform', { value: real });
    }
  }
});

test('on a 1280×800 screen the whole window, frame and title bar included, fits the work area; the page scrolls the rest', () => {
  for (const [area, size] of [[{ width: 1280, height: 775 }, [1080, 727]], [{ width: 1280, height: 705 }, [1080, 657]],
    [{ width: 1024, height: 640 }, [976, 592]]] as const) {
    const s = guideSetup({ workArea: area });
    s.guide.begin();
    const { width, height } = s.made[0]!.options;
    assert.deepEqual([width, height], size, JSON.stringify(area));
    assert.ok(width! + 48 <= area.width && height! + 48 <= area.height, 'content and a frame up to 48 px fit');
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('begin on an open guide, minimized too, only brings it front; after it closed a new guide starts from step 1', () => {
  const s = guideSetup({ activate: true });
  try {
    s.guide.begin();
    const { fake } = s.made[0]!;
    fake.win.emit('ready-to-show');
    assert.equal(fake.calls.at(-1), 'show');
    fake.win.minimize();
    s.guide.begin();
    assert.deepEqual(fake.calls.slice(-2), ['restore', 'show']);
    assert.equal(s.made.length, 1);
    assert.equal(s.guides(), 1);
    s.guide.end('home');
    assert.equal(s.registered.size, 0, 'closing takes the bridge away');
    s.guide.begin();
    assert.equal(s.made.length, 2);
    assert.equal(s.guides(), 2, 'OnboardingHost.begin makes a new model');
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('begin without the built web UI or without config opens nothing', () => {
  const a = guideSetup({ served: false }), b = guideSetup({ ops: false });
  try {
    a.guide.begin();
    b.guide.begin();
    assert.equal(a.made.length + b.made.length, 0);
  } finally {
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  }
});

test('the guide\'s page has the main window\'s guards: links to the system browser, no new window, edit menu, ui.log', () => {
  const opened: string[] = [], menus: unknown[] = [];
  const s0 = guideSetup();
  const uiLog = join(s0.dir, 'web-logs', 'ui.log');
  const s = guideSetup({ guard: { origin: ORIGIN, openExternal: (u) => opened.push(u), popUpMenu: (_c, items) => menus.push(items), uiLog } });
  try {
    s.guide.begin();
    const contents = s.made[0]!.fake.win.webContents;
    let prevented = false;
    contents.emit('will-frame-navigate', { url: 'https://example.com/', isMainFrame: true, preventDefault: () => { prevented = true; } });
    assert.ok(prevented, 'the guide stays on the UI scheme');
    assert.deepEqual(contents.open('https://example.com/new'), { action: 'deny' });
    assert.deepEqual(opened, ['https://example.com/', 'https://example.com/new']);
    contents.emit('context-menu', {}, { isEditable: true, selectionText: '', editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } });
    assert.equal(menus.length, 1, 'a text field has the edit menu');
    contents.emit('console-message', { level: 'error', message: 'boom', sourceId: 'main.js', lineNumber: 3 });
    assert.match(readFileSync(uiLog, 'utf8'), /boom/);
  } finally {
    rmSync(s0.dir, { recursive: true, force: true });
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('end closes the guide; 打开主窗口 opens the main window at 主页, 和她说句话 and a plain end open none', () => {
  for (const [destination, opened] of [['home', ['/home']], ['talk', []], [null, []]] as const) {
    const s = guideSetup();
    s.guide.begin();
    s.guide.end(destination);
    assert.equal(s.made[0]!.fake.calls.at(-1), 'close');
    assert.deepEqual(s.opened, opened, String(destination));
    rmSync(s.dir, { recursive: true, force: true });
  }
});

/** greetOnDesktop toward `destination` over `groups` as agentd's motion-groups reply for `character`; what it played
 *  and posted, `posted` with how many chains were over by then. */
async function greeting(groups: { status: number; body: unknown }, o: { character?: string | null;
  destination?: OnboardingDestination | null } = {}) {
  const asked: string[] = [], played: [string, string][] = [], posted: [string, unknown, number][] = [];
  let over = 0;
  await greetOnDesktop({
    character: () => (o.character === undefined ? 'aster' : o.character),
    agentd: {
      text: async (method, path, json) => {
        if (method === 'GET') {
          asked.push(path);
          return { status: groups.status, body: JSON.stringify(groups.body) };
        }
        posted.push([path, json, over]);
        return { status: 202, body: '{}' };
      },
    },
    playChain: async (character, start) => {
      played.push([character, start]);
      await new Promise((r) => setTimeout(r, 5));
      over += 1;
      return true;
    },
    log: () => {},
  }, o.destination ?? null);
  return { asked, played, posted };
}

const pool = (...clips: string[]) => ({ posture: 'stand', pack: clips.map((clip) => ({ clip, weight: 1 })), proposal: [], rejected: [] });

test('her greeting plays the first clip of her pack\'s user.greet pool, else of character.enter, as the renderer\'s own greeting does', async () => {
  const greet = await greeting({ status: 200, body: { character: 'aster', pools: { 'user.greet': pool('wave', 'bow'), 'character.enter': pool('enter') } } });
  assert.deepEqual(greet.asked, ['/characters/aster/motion-groups']);
  assert.deepEqual(greet.played, [['aster', 'wave']]);
  const enter = await greeting({ status: 200, body: { character: 'aster', pools: { 'user.greet': pool(), 'character.enter': pool('enter') } } });
  assert.deepEqual(enter.played, [['aster', 'enter']]);
});

test('without a greeting clip, a motion graph, her or a renderer that plays chains there is no greeting and no error', async () => {
  const none = await greeting({ status: 200, body: { character: 'aster', pools: { 'user.greet': pool(), 'character.enter': pool() } } });
  assert.deepEqual(none.played, []);
  const missing = await greeting({ status: 404, body: { error: 'motion_graph_missing' } });
  assert.deepEqual(missing.played, []);
  const gone = await greeting({ status: 200, body: {} }, { character: null });
  assert.deepEqual([gone.asked, gone.played], [[], []]);
});

test('after 和她说句话 her opening line is asked of agentd once her greeting is over; another end asks none', async () => {
  const groups = { status: 200, body: { character: 'aster', pools: { 'user.greet': pool('wave') } } };
  const talk = await greeting(groups, { destination: 'talk' });
  assert.deepEqual([talk.played, talk.posted], [[['aster', 'wave']], [['/character/greeting', {}, 1]]]);
  const noClip = await greeting({ status: 404, body: { error: 'motion_graph_missing' } }, { destination: 'talk' });
  assert.deepEqual(noClip.posted, [['/character/greeting', {}, 0]], 'the line comes without a greeting clip too');
  for (const destination of ['home', null] as const) {
    const other = await greeting(groups, { destination });
    assert.deepEqual([other.played, other.posted], [[['aster', 'wave']], []], String(destination));
  }
});

test('playToEnd resolves once her chain is over, its ack refuses it or the link is lost; false when it was not sent', async () => {
  const listeners = new Set<(e: LinkEvent) => void>();
  const link = (sent: boolean, ack: CommandResult = { ok: true }) => ({
    playChain: (_id: string, _c: string, _s: string, _speed?: number, onResult?: (r: CommandResult) => void) => {
      if (sent) queueMicrotask(() => onResult?.(ack));
      return sent;
    },
    on: (l: (e: LinkEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  });
  const emit = (e: LinkEvent) => [...listeners].forEach((l) => l(e));
  const played = (playId: string, phase: string): LinkEvent =>
    ({ kind: 'message', message: { v: 1, type: 'action_played', play_id: playId, id: 'wave', phase, reason: null, chain: 'wave' } });
  let done = false;
  const ends = playToEnd(link(true), 'p1', 'aster', 'wave', () => {}).then((r) => { done = true; return r; });
  emit(played('p1', 'started'));
  emit(played('p0', 'completed'));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(done, false, 'not over while it plays');
  emit(played('p1', 'completed'));
  assert.equal(await ends, true);
  assert.equal(listeners.size, 0);
  assert.equal(await playToEnd(link(true, { ok: false, reason: 'busy' }), 'p2', 'aster', 'wave', () => {}), true);
  const lost = playToEnd(link(true), 'p3', 'aster', 'wave', () => {});
  emit({ kind: 'lost', reason: 'eof' });
  assert.equal(await lost, true);
  assert.equal(await playToEnd(link(false), 'p4', 'aster', 'wave', () => {}), false);
  assert.equal(listeners.size, 0);
});

function context(dir: string, extra: Partial<OpsContext> = {}): OpsContext {
  return {
    surface: 'onboarding', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null,
    store: null, diag: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, pickPackage: async () => null, saveFile: async () => false },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
    ...extra,
  };
}

async function call(ops: ReadonlyMap<string, Handler<PageSession>>, op: string, args: unknown[] = [], page = new PageSession(() => {}),
  surface: 'main' | 'onboarding' = 'onboarding') {
  return handle(surface, sender, { op, args }, ops, page);
}

/** The guide over `config`; `complete` walks to its closing screen first; `ends`, `restarts` and `quick` count what its end did. */
function closing(dir: string, config: Record<string, unknown>) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const ends: (OnboardingDestination | null)[] = [];
  const told: string[][] = [];
  const greets: (OnboardingDestination | null)[] = [];
  let restarts = 0, quick = 0;
  const ops = registry(context(dir, {
    settingsChanged: (keys) => { told.push(keys); },
    endOnboarding: (destination) => {
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).onboarding_done, true, 'marked before it ends');
      ends.push(destination);
    },
    openQuickInput: () => { quick += 1; },
    greet: (destination) => { greets.push(destination); },
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, ...coalescedRestart(() => { restarts += 1; }), avatar: () => ({ kind: 'stopped' }) },
  }));
  const complete = async (...args: unknown[]) => {
    for (let i = 0; i < 3; i += 1) assert.ok((await call(ops, 'onboarding.advance')).ok);
    return call(ops, 'onboarding.complete', args);
  };
  return { ops, ends, told, complete, restarts: () => restarts, quick: () => quick, greets: () => greets,
    config: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) };
}

const stateOf = (reply: Awaited<ReturnType<typeof call>>) => {
  assert.ok(reply.ok);
  return reply.value as { step: number; done: boolean; canAdvance: boolean; steps: { id: number; title: string; result: string }[] };
};

test('the guide runs 角色 → 对话 → 声音 → 完成; 下一步 records a step done, 稍后再连 skipped, a step cell jumps without one', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, {});
    const first = stateOf(await call(g.ops, 'onboarding.state'));
    assert.deepEqual(first.steps.map((s) => [s.title, s.result]), [['角色', 'todo'], ['对话', 'todo'], ['声音', 'todo'], ['完成', 'todo']]);
    assert.deepEqual([first.step, first.canAdvance, first.done], [1, true, false]);
    assert.equal(stateOf(await call(g.ops, 'onboarding.advance')).step, 2);
    const skipped = stateOf(await call(g.ops, 'onboarding.advance', [{ skip: true }]));
    assert.deepEqual([skipped.step, skipped.steps.map((s) => s.result)], [3, ['done', 'skipped', 'todo', 'todo']]);
    assert.equal(stateOf(await call(g.ops, 'onboarding.goto', [1])).step, 1);
    const last = stateOf(await call(g.ops, 'onboarding.goto', [4]));
    assert.deepEqual([last.step, last.canAdvance, last.steps.map((s) => s.result)], [4, false, ['done', 'skipped', 'todo', 'todo']]);
    assert.deepEqual(await call(g.ops, 'onboarding.advance'), { ok: false, error: { code: 'invalid_state', detail: 'cannot advance this step' } });
    for (const bad of [0, 5, 2.5, '2', null]) {
      assert.deepEqual(await call(g.ops, 'onboarding.goto', [bad]), { ok: false, error: { code: 'invalid_args', detail: 'onboarding step' } });
    }
    for (const bad of [{ skip: false }, { skip: true, x: 1 }, 'skip']) {
      assert.deepEqual(await call(g.ops, 'onboarding.advance', [bad]), { ok: false, error: { code: 'invalid_args', detail: 'onboarding advance' } });
    }
    assert.deepEqual(g.config(), {}, 'moving through the steps writes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a guide run again after onboarding_done is a new guide: not done, at step 1, and it advances, skips and completes', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { onboarding_done: true });
    const first = stateOf(await call(g.ops, 'onboarding.state'));
    assert.deepEqual([first.step, first.done, first.canAdvance], [1, false, true]);
    assert.equal(stateOf(await g.complete()).done, true);
    assert.deepEqual(g.ends, [null]);
    const again = closing(dir, { onboarding_done: true });
    assert.equal(stateOf(await call(again.ops, 'onboarding.advance')).step, 2);
    assert.equal(stateOf(await call(again.ops, 'onboarding.skip')).done, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('完成 stores only onboarding_done, closes the guide and has her greet; 和她说句话 opens 快速输入, 打开主窗口 the main window at 主页', async () => {
  const dir = tempDir();
  try {
    for (const [args, end, quick] of [[[], null, 0], [[{}], null, 0], [[{ destination: 'talk' }], 'talk', 1], [[{ destination: 'home' }], 'home', 0]] as const) {
      const g = closing(dir, { mute: false, plugins: { light_ai: true } });
      const reply = stateOf(await g.complete(...args));
      assert.equal(reply.done, true);
      assert.deepEqual(g.config(), { mute: false, onboarding_done: true, plugins: { light_ai: true } });
      assert.deepEqual([g.ends, g.quick(), g.restarts(), g.greets()], [[end], quick, 0, [end]], JSON.stringify(args));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跳过引导 stores only onboarding_done from any step and closes the guide without opening anything', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { mute: true });
    assert.ok((await call(g.ops, 'onboarding.advance')).ok);
    assert.equal(stateOf(await call(g.ops, 'onboarding.skip')).done, true);
    assert.deepEqual(g.config(), { mute: true, onboarding_done: true });
    assert.deepEqual([g.ends, g.quick(), g.greets()], [[null], 0, []]);
    assert.deepEqual(await call(g.ops, 'onboarding.skip'), { ok: false, error: { code: 'invalid_state', detail: 'the guide is done' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onboarding.complete refuses an argument other than nothing or { destination?: home | talk }, and any step but the last', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { mute: false });
    assert.deepEqual(await call(g.ops, 'onboarding.complete'), { ok: false, error: { code: 'invalid_state', detail: 'complete at the last step' } });
    for (const bad of ['home', { destination: 'model' }, { destination: 'plugins' }, { companion: 'chat' }]) {
      assert.deepEqual(await call(g.ops, 'onboarding.complete', [bad]), { ok: false, error: { code: 'invalid_args', detail: 'onboarding destination' } });
    }
    assert.deepEqual(g.config(), { mute: false });
    assert.deepEqual([g.ends, g.greets()], [[], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('完成 that cannot write config.json keeps the guide open with the error', { skip: POSIX_MODES }, async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { mute: false });
    chmodSync(dir, 0o500);
    const reply = await g.complete();
    chmodSync(dir, 0o700);
    assert.ok(reply.ok);
    assert.equal((reply.value as { completionError: string | null }).completionError, '配置未能保存，请检查配置文件写入权限后点击“完成”重试');
    assert.deepEqual([g.ends, g.restarts(), g.greets()], [[], 0, []]);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide saves only its own rows, at once, restarts agentd for a row the backend takes at start and tells the other windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir();
  try {
    const g = closing(dir, { plugins: { light_ai: false } });
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.light_ai': true }]), { ok: true, value: { restart: 'backend', notApplied: [] } });
    assert.deepEqual(g.config(), { plugins: { light_ai: true } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1);
    assert.deepEqual(await call(g.ops, 'settings.save', [{ hk_ptt: '⌃⌥V' }]), { ok: true, value: { restart: 'none', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1, 'a hot key needs no restart');
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.harness_bridge': true }]), { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 2, 'a local kernel the guide picks runs on the bridge');
    for (const id of ['plugins.computer_use', 'login', 'kernel']) {
      assert.deepEqual(await call(g.ops, 'settings.save', [{ mute: true, [id]: true }]),
        { ok: false, error: { code: 'op_not_allowed', detail: `settings.save ${id}` } });
    }
    assert.deepEqual(g.config(), { plugins: { light_ai: true, harness_bridge: true }, voice_hotkey: 'control+option+v' });
    assert.deepEqual(g.told, [['plugins.light_ai'], ['voice_hotkey'], ['plugins.harness_bridge']], 'refused saves tell no one');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the settings page restarts agentd once, 2 s after the last save of a row the backend takes at start, and not for other rows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ plugins: { light_ai: false } }));
    let restarts = 0;
    const main = registry(context(dir, { surface: 'main',
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, ...coalescedRestart(() => { restarts += 1; }), avatar: () => ({ kind: 'stopped' }) } }));
    assert.deepEqual(await call(main, 'settings.save', [{ 'plugins.computer_use': true }], undefined, 'main'),
      { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(1500);
    assert.deepEqual(await call(main, 'settings.save', [{ 'plugins.light_ai': true }], undefined, 'main'),
      { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(1999);
    assert.equal(restarts, 0, 'a save within 2 s of the last one waits for it');
    t.mock.timers.tick(1);
    assert.equal(restarts, 1);
    assert.deepEqual(await call(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(restarts, 1, 'a row agentd reads live needs no restart');
    await call(main, 'settings.save', [{ 'plugins.computer_use': false }], undefined, 'main');
    assert.deepEqual(await call(main, 'supervisor.restart', ['agentd'], undefined, 'main'), { ok: true, value: null });
    t.mock.timers.tick(2000);
    assert.equal(restarts, 2, '立即重启后台 drops the restart a save started');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save from the main window tells the other windows once, and a save that changes nothing tells no one', async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
    const told: string[][] = [];
    const main = registry(context(dir, { surface: 'main', settingsChanged: (keys) => { told.push(keys); } }));
    assert.deepEqual(await call(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(await call(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(told, [['mute']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Push-to-talk on a fake clock and helper that records `ms`, hearing `text`, with `levels` RMS buffers in between. */
async function trialRun(levels: number[], ms: number, text: string) {
  let clock = 1_800_000_000_000;
  const trials: VoiceTrial[] = [];
  const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
  const answers: Record<string, HelperAnswer> = { 'ptt.register': ok({}), 'permissions.status': ok({ microphone: 'granted' }),
    'speech.model': ok({ state: 'ready', bytes: null, source: 'apple' }), 'mic.start': ok({}), 'mic.stop': ok({ text }) };
  const ptt = new PushToTalk('control+option+space', {
    helper: { hello: { ops: ['ptt.register', 'ptt.unregister', 'permissions.status', 'speech.model', 'speech.fetch', 'mic.start', 'mic.stop'] },
      request: async (op) => answers[op] ?? { ok: false, error: { code: 'unsupported' } } },
    agentd: async () => ({ status: 202, body: JSON.stringify({ line_id: 'l1' }) }),
    stopSpeech: () => {}, onHint: () => {}, onTrial: (t) => trials.push(t), locale: async () => 'zh-CN', now: () => clock,
    after: () => () => {}, log: () => {},
  });
  ptt.helper(true);
  ptt.agentd(true);
  await settle(20);
  ptt.event('ptt.down', {});
  await settle(20);
  for (const rms of levels) {
    clock += ms / levels.length;
    ptt.event('mic.level', { session: 'ptt-1', rms });
  }
  ptt.event('speech.partial', { session: 'ptt-1', text: '你好' });
  ptt.event('ptt.up', {});
  await settle(20);
  return trials;
}

test('push-to-talk hands every hint change its trial readout: the last 40 levels as 0–20 pt bars, mm:ss and the words', async () => {
  const trials = await trialRun([...Array(45).fill(0.01), 0.001, 1, 0.1, 0], 62_500, '你好 世界');
  assert.ok(trials.length > 0);
  const listening = trials.findLast((t) => t.transcript === '你好')!;
  assert.equal(listening.levels.length, 40);
  const height = (rms: number) => (20 * Math.log10(rms) + 50) / 50 * 20;
  assert.deepEqual(listening.levels.slice(-5), [height(0.01), 0, 20, height(0.1), 0], 'below −50 dBFS and silence are 0');
  assert.equal(listening.elapsed, '01:02');
  assert.deepEqual(trials[0], { levels: [], elapsed: '00:00', transcript: '' }, 'a press starts a new try');
  assert.deepEqual(trials.at(-1), listening, 'the sent hint keeps the readout of the try');
});

test('app.action quit quits the app through its port', async () => {
  const dir = tempDir();
  try {
    let quits = 0;
    const ops = registry(context(dir, { surface: 'main', quit: () => { quits += 1; } }));
    assert.deepEqual(await call(ops, 'app.action', ['quit'], undefined, 'main'), { ok: true, value: null });
    assert.equal(quits, 1);
    assert.deepEqual(await call(registry(context(dir, { surface: 'main' })), 'app.action', ['quit'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'quit' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action adjust_camera opens the camera overlay through its port', async () => {
  const dir = tempDir();
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', adjustCamera: () => { opened += 1; return true; } }));
    assert.deepEqual(await call(ops, 'app.action', ['adjust_camera'], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await call(registry(context(dir, { surface: 'main', adjustCamera: () => false })), 'app.action', ['adjust_camera'], undefined, 'main'),
      { ok: false, error: { code: 'failed', detail: '角色未显示或当前角色不支持调整镜头' } });
    assert.deepEqual(await call(registry(context(dir, { surface: 'main' })), 'app.action', ['adjust_camera'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'adjust_camera' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action check_updates runs 检查更新 through its port; it fails where this run checks for no updates', async () => {
  const dir = tempDir();
  try {
    let checks = 0;
    const ops = registry(context(dir, { surface: 'main', checkUpdates: () => { checks += 1; } }));
    assert.deepEqual(await call(ops, 'app.action', ['check_updates'], undefined, 'main'), { ok: true, value: null });
    assert.equal(checks, 1);
    assert.deepEqual(await call(registry(context(dir, { surface: 'main' })), 'app.action', ['check_updates'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'check_updates' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action open_onboarding opens the guide through its port', async () => {
  const dir = tempDir();
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', openOnboarding: () => { opened += 1; } }));
    assert.deepEqual(await call(ops, 'app.action', ['open_onboarding'], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await call(registry(context(dir, { surface: 'main' })), 'app.action', ['open_onboarding'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'open_onboarding' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.openQuickInput opens the desktop 快速输入; without config it fails', async () => {
  const dir = tempDir();
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', openQuickInput: () => { opened += 1; } }));
    assert.deepEqual(await call(ops, 'app.openQuickInput', [], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await call(registry(context(dir, { surface: 'main', openQuickInput: null })), 'app.openQuickInput', [], undefined, 'main'),
      { ok: false, error: { code: 'failed', detail: '快速输入不可用（配置异常）' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info carries the build commit the shell read; without it empty', async () => {
  const dir = tempDir();
  try {
    const info = async (app: OpsContext['app']) => {
      const r = await call(registry(context(dir, { surface: 'main', app })), 'app.info', [], undefined, 'main');
      return (r as { ok: true; value: Record<string, unknown> }).value.buildGit;
    };
    assert.equal(await info({ version: '0', os: 'test', buildGit: 'abc1234' }), 'abc1234');
    assert.equal(await info({ version: '0', os: 'test' }), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info gives the hook installer\'s dry run and install steps when the shell has the command', async () => {
  const dir = tempDir();
  try {
    const steps = async (library: OpsContext['library']) => {
      const r = await call(registry(context(dir, { surface: 'main', library })), 'app.info', [], undefined, 'main');
      return (r as { ok: true; value: Record<string, unknown> }).value.hookInstallSteps;
    };
    const cmd = "'/py' '/agentd/tools/install_hooks.py' --hook-script '/s/bin/agentic-complex-hook'";
    assert.deepEqual(await steps({ catalog: null, launched: '', characterName: '', hookCommand: cmd,
      runTool: async () => ({ last: '', status: 0, stderr: '' }), rosterChanged: () => {} }), [
      { label: '预览将修改的项', command: `${cmd} --dry-run`, terminal: true },
      { label: '确认并执行安装', command: cmd, terminal: true },
    ]);
    assert.deepEqual(await steps(null), [], 'config.json did not load');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info reads the dev deployment\'s dev-receipt.json at each call; one without its four fields is none (DevResources.receipt)', async () => {
  const dir = tempDir();
  try {
    const dev = join(dir, 'current');
    mkdirSync(dev);
    const info = async () => {
      const r = await call(registry(context(dir, { surface: 'main', config: { path: join(dir, 'config.json'), supportDir: dir, devResources: dev } })),
        'app.info', [], undefined, 'main');
      const v = (r as { ok: true; value: Record<string, unknown> }).value;
      return [v.source, v.devCommit, v.devDirty, v.devUiHash, v.devAgentdHash];
    };
    assert.deepEqual(await info(), ['dev', '', false, '', ''], 'no receipt yet');
    writeFileSync(join(dev, 'dev-receipt.json'), JSON.stringify({ commit: 'abc', dirty: true, ui_sha256: 'u', agentd_sha256: 'a', part: 'web' }));
    assert.deepEqual(await info(), ['dev', 'abc', true, 'u', 'a']);
    writeFileSync(join(dev, 'dev-receipt.json'), JSON.stringify({ commit: 'abc', dirty: true, ui_sha256: 'u' }));
    assert.deepEqual(await info(), ['dev', '', false, '', ''], 'agentd_sha256 missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复制诊断 works while config.json does not load, from the logs the launch error went to', async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'config.json'), '{');
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'companion.log'), 'CONFIG_ERROR config.json unreadable: JSON 无效\n');
    let copied = '';
    const ops = registry(context(dir, { surface: 'main', config: { path: join(dir, 'config.json'), supportDir: null, devResources: null },
      clipboard: { writeText: (text) => { copied = text; } } }));
    assert.deepEqual(await call(ops, 'app.action', ['copy_diagnostics'], undefined, 'main'), { ok: true, value: null });
    assert.equal(copied.split('\n').at(-1), '错误行数：companion.log 1，agentd.log 0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('the build number is the packaged app\'s Info.plist CFBundleVersion, else ? (DiagnosticsReport.text)', () => {
  const dir = tempDir();
  try {
    assert.equal(bundleBuild(null), '?', 'not packaged');
    assert.equal(bundleBuild(dir), '?', 'no Info.plist');
    writeFileSync(join(dir, 'Info.plist'), '<?xml version="1.0"?>\n<plist version="1.0"><dict><key>CFBundleName</key><string>A</string></dict></plist>');
    assert.equal(bundleBuild(dir), '?', 'no CFBundleVersion');
    writeFileSync(join(dir, 'Info.plist'), '<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleVersion</key>\n\t<string>20261120.141852</string>\n</dict>\n</plist>');
    assert.equal(bundleBuild(dir), '20261120.141852');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复制诊断 lists the renderer\'s real state beside agentd\'s', async () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, 'logs'));
    let copied = '';
    const ops = registry(context(dir, {
      surface: 'main', clipboard: { writeText: (text) => { copied = text; } },
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'failed', reason: 'exit 3' }) },
    }));
    assert.ok((await call(ops, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.deepEqual(copied.split('\n').slice(3, 7), ['子进程', 'agentd: running', 'avatar: failed(?)', '']);
    assert.equal(copied.split('\n')[0], 'Agentic Complex 0 (?)');
    const view = (id: string): ServiceView => (id === 'tts' ? { mode: 'ssh', state: { kind: 'external' }, pid: null, detail: null, reachable: null }
      : { mode: 'url', state: null, pid: null, detail: null, reachable: null });
    const tunneled = registry(context(dir, {
      surface: 'main', clipboard: { writeText: (text) => { copied = text; } },
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'running' }) },
      services: { view, start: async () => ({ ok: true, line: null }), stop: async () => ({ ok: true, line: null }),
        restart: async () => ({ ok: true, line: null }), saved: () => {} },
    }));
    assert.ok((await call(tunneled, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.deepEqual(copied.split('\n').slice(6, 8), ['tts: external', '']);
    const built = registry(context(dir, { surface: 'main', clipboard: { writeText: (text) => { copied = text; } }, app: { version: '1.2', os: 'test', build: '77' } }));
    assert.ok((await call(built, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.equal(copied.split('\n')[0], 'Agentic Complex 1.2 (77)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
