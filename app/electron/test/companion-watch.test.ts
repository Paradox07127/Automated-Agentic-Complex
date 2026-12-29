// 一起看 in the shell (src/main/context/companion-watch.ts): which windows it offers, and what it tells agentd of the picked one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WatchState } from '../../../protocol/ui-bridge/desktop.mts';
import { HIDE_ALL, parseBlacklist } from '../src/common/attention.ts';
import type { C12Window } from '../src/common/ops.generated.ts';
import { CompanionWatch } from '../src/main/context/companion-watch.ts';
import { attentionSample, err, ok } from './fake-helper.ts';
import { settle } from './wait.ts';

const win = (window_id: number, over: Partial<C12Window> = {}): C12Window => ({ window_id, pid: 700 + window_id, layer: 0, alpha: 1,
  bounds: { x: 0, y: 0, width: 800, height: 600 }, title: `title ${window_id}`, app_name: `App ${window_id}`, app_id: `app.${window_id}`, ...over });
const FILM = win(1, { app_name: 'IINA', app_id: 'com.colliderli.iina', title: 'film.mkv' });
const PICKED = { window_id: 1, pid: 701, app: 'IINA', bundle_id: 'com.colliderli.iina', title: 'film.mkv' };

function setup() {
  const s = { windows: [FILM] as C12Window[] | null, front: { pid: 701, windowId: 1 }, dead: false, now: 0, rules: parseBlacklist({ app_names: ['Secret'], titles: ['bank'] }),
    timers: [] as (() => void)[], told: [] as string[], agentd: { watch: null, ended: null } as WatchState };
  const c = new CompanionWatch({
    helper: { request: async () => (s.windows ? ok({ windows: s.windows }) : err('helper_exited')) },
    blacklist: () => s.rules, ownPids: () => [799], alive: () => !s.dead,
    front: () => ({ ...attentionSample().front!, ...s.front }),
    agentd: async (method, _, body) => {
      if (method === 'POST') {
        const state = body!.state as string;
        s.told.push(state);
        s.agentd = state === 'gone' ? { watch: null, ended: 'window_gone' } : { watch: { ...s.agentd.watch!, paused: state === 'away' }, ended: null };
      }
      return { status: 200, body: { ...s.agentd } };
    },
    now: () => s.now,
    after: (_ms, fn) => { s.timers.push(fn); return () => { s.timers = s.timers.filter((f) => f !== fn); }; },
    changed: () => {},
  });
  const tell = async () => { c.receive({ event: 'watch_state', id: null, data: '{}' }); await settle(); };
  return { s, c, tell,
    start: async () => {
      c.agentd(true);
      await settle();
      s.agentd = { watch: { id: 'w1', window: PICKED, paused: false }, ended: null };
      await tell();
    },
    second: async () => { s.now += 1000; for (const fn of s.timers.splice(0)) fn(); await settle(); } };
}

test('一起看 offers the windows of known programs: no excluded one, no browser, none of ours, none that cannot be told', async () => {
  const { s, c } = setup();
  s.windows = [FILM, win(2, { layer: 3 }), win(3, { app_name: 'Secret' }), win(4, { title: 'My Bank' }), win(5, { app_id: 'com.google.Chrome' }),
    win(6, { app_id: null, exe: 'msedge.exe' }), win(7, { app_id: 'Some.Package_x!App', exe: null }), win(8, { pid: 799 }), win(9, { app_id: null }), win(10, { app_name: null }),
    win(11, { layer: 25 }), win(12, { alpha: 0 }), win(13, { bounds: { x: 0, y: 0, width: 800, height: 30 } }), win(14, { app_id: 'local.agenticcomplex.companion' })];
  assert.deepEqual((await c.windows())!.map((w) => w.window_id), [1, 2]);
  assert.deepEqual((await c.windows())![0], PICKED);
  s.rules = HIDE_ALL;
  assert.deepEqual(await c.windows(), []);
  s.windows = null;
  assert.equal(await c.windows(), null);
});

test('一起看 pauses while the picked window does not show, and only its end or its program\'s ends it', async () => {
  const { s, start, second } = setup();
  await start();
  assert.deepEqual(s.told, ['front']);
  await second();
  assert.deepEqual(s.told, ['front'], 'no news, no word');
  // Another Space, or minimized: the whole program is behind.
  s.windows = [win(2)];
  s.front = { pid: 702, windowId: 2 };
  for (let i = 0; i < 20; i++) await second();
  assert.deepEqual(s.told, ['front', 'away']);
  s.windows = [win(2), FILM];
  await second();
  assert.deepEqual(s.told, ['front', 'away', 'shown']);
  s.rules = parseBlacklist({ app_names: ['IINA'] });
  await second();
  assert.equal(s.told.at(-1), 'away', 'excluded since');
  s.rules = parseBlacklist({});
  // Closed: its program shows another window, of the same name too.
  s.windows = [{ ...FILM, window_id: 20 }];
  s.front = { pid: 701, windowId: 20 };
  await second();
  assert.equal(s.told.at(-1), 'away');
  for (let i = 0; i < 5; i++) await second();
  assert.equal(s.told.at(-1), 'gone');
  assert.deepEqual(s.timers, []);
});

test('一起看 leaves no timer behind once its program quits, agentd ends it or the plug-in goes off', async () => {
  for (const [name, end] of Object.entries({
    quit: async (t) => { t.s.dead = true; await t.second(); assert.equal(t.s.told.at(-1), 'gone'); },
    ended: async (t) => { t.s.agentd = { watch: null, ended: 'quiet' }; await t.tell(); assert.equal(t.c.state.ended, 'quiet'); },
    off: async (t) => { t.c.agentd(false); },
  } satisfies Record<string, (t: ReturnType<typeof setup>) => Promise<void>>)) {
    const t = setup();
    await t.start();
    assert.equal(t.s.timers.length, 1, name);
    await end(t);
    assert.deepEqual([t.c.state.watch, t.s.timers], [null, []], name);
    const told = t.s.told.length;
    await t.second();
    assert.equal(t.s.told.length, told, name);
  }
});
