import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { CharacterSwitch, type SwitchPorts } from '../src/common/switch.ts';
import { TITLE_MAX_MS, TITLE_MIN_MS, TitleOverlay, titleScreen } from '../src/main/title/overlay.ts';
import { settle } from './wait.ts';

type Handler = (...args: unknown[]) => void;

/** A BrowserWindow in miniature: what the overlay calls on it, recorded; `load` fires its page's did-finish-load. */
function fakeWindow(n: number) {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let destroyed = false;
  const win = {
    webContents: { once: (name: string, fn: Handler) => handlers.set(name, fn) },
    isDestroyed: () => destroyed,
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    setBounds: (b: { x: number; y: number; width: number; height: number }) => calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`),
    showInactive: () => calls.push('showInactive'),
    destroy: () => {
      destroyed = true;
      calls.push('destroy');
    },
  };
  return { n, win: win as unknown as BrowserWindow, calls, load: () => handlers.get('did-finish-load')?.() };
}

const HER = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1055 } };
const MAIN = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

function setup() {
  /** agentd's commit answers when `commit.open` is called; open until a test holds it. */
  const commit = { held: false, open: () => {}, };
  const ports: SwitchPorts = {
    record: () => {},
    agentdRunning: () => true,
    prepare: async (id) => ({ kind: 'prepared', switchId: id }),
    commit: () => commit.held ? new Promise((r) => { commit.open = () => r({ kind: 'committed' }); }) : Promise.resolve({ kind: 'committed' }),
    abort: async () => ({ kind: 'aborted' }),
    setAgentdCharacter: async () => ({ kind: 'changed', changed: true }),
    readAgentd: async () => null,
    setCharacter: () => true, restartAvatar: () => {}, persist: () => {}, renderable: () => true, known: () => true, log: () => {},
  };
  const sw = new CharacterSwitch(ports);
  const windows: ReturnType<typeof fakeWindow>[] = [];
  const state = { on: true, current: '2' as string | null };
  const title = new TitleOverlay({
    url: 'agentic-complex-ui://app/stack.html#/title',
    makeWindow: () => {
      const w = fakeWindow(windows.length);
      windows.push(w);
      return w.win;
    },
    // The main screen 900 high, y up.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    screen: () => titleScreen(state.current, [MAIN, HER]),
    names: (id) => ({ a: { name: '佩丽卡', en: 'Perlica' }, b: { name: '管理员', en: '' } } as Record<string, { name: string; en: string }>)[id]
      ?? { name: id, en: '' },
    enabled: () => state.on,
    log: () => {},
  });
  sw.onChange = (v) => title.view(v);
  /** Switches to `id` and lets the avatar answer `reply`. */
  const to = async (id: string, reply: 'changed' | 'failed' = 'changed') => {
    sw.select(id);
    await settle(20);
    sw.avatar(reply === 'changed' ? { kind: 'changed', id } : { kind: 'failed', id, reason: 'no_such_character' });
    await settle(20);
  };
  return { sw, title, windows, state, to, commit };
}

/** Runs `body` with setTimeout and Date on a mock clock. */
async function clocked(body: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    await body();
  } finally {
    mock.timers.reset();
  }
}

test('a title whose page never loads, or whose switch never ends, goes 12 s after it opened', () => clocked(async () => {
  const t = setup();
  t.sw.avatar({ kind: 'current', id: 'b' });
  t.sw.select('a');
  await settle(20);
  mock.timers.tick(TITLE_MAX_MS - 1);
  assert.ok(!t.windows[0]!.calls.includes('destroy'));
  mock.timers.tick(1);
  assert.equal(t.windows[0]!.calls.at(-1), 'destroy', 'never loaded, never shown, gone');
  assert.ok(!t.windows[0]!.calls.includes('showInactive'));
  t.sw.avatar({ kind: 'changed', id: 'a' });
  await settle(20);
  t.sw.select('b');
  await settle(20);
  t.windows[1]!.load();
  mock.timers.tick(TITLE_MAX_MS);
  assert.equal(t.windows[1]!.calls.at(-1), 'destroy', 'shown, the avatar never answered, gone');
}));

test('a new switch picked while the title shows replaces it; with the setting off nothing shows', () => clocked(async () => {
  const t = setup();
  t.sw.avatar({ kind: 'current', id: 'b' });
  t.commit.held = true;
  t.sw.select('a');
  await settle(20);
  t.windows[0]!.load();
  t.sw.select('b');
  t.sw.avatar({ kind: 'changed', id: 'a' });
  await settle(20);
  t.commit.open();
  await settle(20);
  assert.equal(t.windows.length, 2, 'the kept choice opens its own title');
  assert.equal(t.windows[0]!.calls.at(-1), 'destroy', 'the showing one goes at once, its TITLE_MIN_MS or not');
  assert.match(t.windows[1]!.calls[1]!, /name=%E7%AE%A1%E7%90%86%E5%91%98$/);
  t.windows[1]!.load();
  t.commit.held = false;
  t.sw.avatar({ kind: 'changed', id: 'b' });
  await settle(20);
  mock.timers.tick(TITLE_MIN_MS);
  t.state.on = false;
  await t.to('a');
  assert.equal(t.windows.length, 2);
  assert.equal(t.windows[1]!.calls.at(-1), 'destroy');
  t.title.stop();
}));

test('a page that fails to load is logged and its title closed, with no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const w = fakeWindow(0);
    (w.win as unknown as { loadURL: () => Promise<void> }).loadURL = () => Promise.reject(new Error('ERR_FILE_NOT_FOUND (-6)'));
    const lines: string[] = [];
    const title = new TitleOverlay({ url: 'agentic-complex-ui://app/stack.html#/title', makeWindow: () => w.win,
      toDip: (r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }), screen: () => MAIN.frame, names: (id) => ({ name: id, en: '' }),
      enabled: () => true, log: (line) => lines.push(line) });
    const view = { current: 'b', shown: 'b', agentd: 'b', failure: null };
    title.view({ ...view, pending: 'a', switching: false });
    title.view({ ...view, pending: null, switching: true });
    await settle(20);
    assert.equal(w.calls.at(-1), 'destroy');
    assert.match(lines.join('\n'), /ERR_FILE_NOT_FOUND/);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
