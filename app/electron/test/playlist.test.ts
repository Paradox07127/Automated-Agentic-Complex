// The two surfaces over one desktop queue and a renderer whose answers the test sends.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { changedShelf, danceUndo, EMPTY_SHELF, type DanceLoop, type DancesState } from '../../../protocol/ui-bridge/dances.mts';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import type { PlayFrom } from '../src/common/playlist.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { danceCommands } from '../src/main/commands/dance.ts';
import type { Dances } from '../src/main/dances.ts';
import { countedIn, danceKey, danceLibraryChanged, playlistSides, type AvatarHost } from '../src/main/ops/avatar.ts';
import { registry } from '../src/main/ops/index.ts';
import { opsContext } from './ops-context.ts';
import { settle } from './wait.ts';

const IDS = ['mmd_a', 'mmd_b', 'mmd_c', 'mmd_d', 'mmd_e'];

type Saved = { items?: string[]; loop?: DanceLoop; speed?: number; count_in?: number };
function show(list: Saved) {
  const dir = mkdtempSync(join(tmpdir(), 'playlist-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let saves = 0;
  // Each save has a size of its own: Windows can give two in a row one time, and the shell reads the file again only when either changes.
  const save = (l: Saved) => writeFileSync(join(dir, 'config.json'), JSON.stringify({ motion_playlist: { items: IDS, loop: 'off', speed: 1, ...l } }) + ' '.repeat(saves += 1));
  save(list);
  const played: string[] = [], made: string[] = [];
  const bars: ReturnType<typeof countedIn>[] = [], states: DancesState[] = [], stops: string[] = [], speeds: number[] = [], loops: boolean[] = [], from: number[] = [], controls: unknown[] = [], solo: unknown[] = [], held: boolean[] = [], notices: string[] = [];
  const heard: ((e: unknown) => void)[] = [], hear = (e: unknown) => heard.forEach((h) => h(e));
  const link = {
    hello: {}, actionProgress: null as { id: string; paused: boolean } | null, currentCharacter: 'si', dressed: (c: string) => c, livePlays: [] as { playId: string; id: string }[], waits: false, playWaits: () => link.waits, stopAction: (id: string) => stops.push(id),
    on: (cb: typeof hear) => { heard.push(cb); return () => {}; },
    playAction: async (_: string, id: string, _speed: number, _loop: boolean, start?: PlayFrom) => hear({ kind: 'message', message: { type: 'action_played', play_id: `solo-${solo.push([id, start?.at ?? 0, start?.paused ?? false])}`, id, phase: 'started' } }),
    controlAction: async (c: unknown) => { controls.push(c); },
    playListed: (_: string, id: string, speed: number, loop: boolean, start?: PlayFrom) => {
      from.push(start?.at ?? 0);
      held.push(start?.paused ?? false);
      speeds.push(speed);
      loops.push(loop);
      return `play-${played.push(id)}`;
    },
  };
  const dances: { list(): Promise<{ entries: { id: string; has_camera?: boolean; use_camera?: boolean; trim?: [number, number]; failed: Record<string, string> }[] }>; ahead(c: string, id: string): void } = {
    list: async () => ({ entries: [...IDS.map((id) => ({ id, failed: {} })), { id: 'mmd_bad', failed: { si: 'missing' } }] }),
    ahead: (_: string, id: string) => made.push(id),
  };
  const receipts: unknown[] = [], program = danceCommands({ link: link as unknown as AvatarHost, folder: () => 'made', log: () => {},
    post: async (path, body) => { if (path === '/shell/receipts') receipts.push(body); return { status: 200 }; } });
  let looked = 0;
  const ctx: ReturnType<typeof opsContext> = opsContext(dir, { danceLookChanged: () => { looked += 1; }, programDance: program.owns, avatar: link as unknown as AvatarHost, dances: dances as unknown as Dances, queueChanged: () => void bars.push(countedIn(ctx)), notice: (text) => void notices.push(text) });
  const page = new PageSession((_, stream, _kind, e) => { if (stream === 'dances.onChange') states.push(JSON.parse(e!.data)); });
  const surfaces = { main: registry(ctx), stack: registry({ ...ctx, surface: 'stack' }) };
  const call = async (op: string, arg?: unknown, on: 'main' | 'stack' = 'main') => {
    return ask(op, op === 'avatar.playAction' ? [arg, 1] : arg === undefined ? [] : [arg], on);
  };
  const ask = async (op: string, args: unknown[], on: 'main' | 'stack' = 'main') => {
    const r = await handle(on, { mainFrame: true, origin: ORIGIN }, { op, args }, surfaces[on], page);
    return r.ok ? r.value : r.error;
  };
  return {
    played, made, save, call, link, bars, states, stops, speeds, loops, from, held, controls, solo, dances, notices, agentd: ctx.agentd, path: ctx.config.path,
    op: (op: string, ...args: unknown[]) => ask(op, args),
    counted: () => countedIn(ctx),
    looked: () => looked,
    sides: () => playlistSides(ctx),
    changed: () => danceLibraryChanged(ctx),
    get: () => call('dances.get') as Promise<DancesState>,
    toggle: () => danceKey(ctx, 'toggle'),
    key: (what: 'toggle' | 'stop') => danceKey(ctx, what),
    progress: (t: number, part: [number, number] | null = null, playId = `play-${played.length}`) => hear({ kind: 'actionProgress', progress: { playId, id: played.at(-1), t, duration: 10, part } }),
    /** What her renderer says of the dance playing now. */
    hears: (phase: string, reason?: string) => hear({ kind: 'message', message: { type: 'action_played', play_id: `play-${played.length}`, id: played.at(-1), phase, reason } }),
    lost: () => hear({ kind: 'lost', reason: 'closed' }),
    /** What another program asks for over agentd's feed, and the answer to it. */
    asks: async (op: 'play' | 'stop', id = '') => {
      program.received({ event: 'dance', id: '1', data: JSON.stringify({ request_id: op, op, dance_id: 'd1', id, character: 'si' }) });
      for (let i = 0; i < 40; i += 1) await Promise.resolve();
      return receipts.at(-1);
    },
    /** Her renderer is asked to end for a restart `t` seconds into the dance, and dances on until it has; `last`: what it says before. */
    restarts: (t: number, more: { playId?: string; id?: string; paused?: boolean; rate?: number; part?: [number, number] | null } = {}, last = () => {}) => {
      const on = (at: number) => ({ playId: `play-${played.length}`, id: played.at(-1)!, t: at, duration: 100, paused: false, rate: 1, shift: 0, part: null, ...more });
      link.actionProgress = on(t);
      hear({ kind: 'restarting' });
      hear({ kind: 'actionProgress', progress: on(t + 0.5) });
      last();
      link.actionProgress = null;
      hear({ kind: 'actionProgress', progress: null });
      hear({ kind: 'lost', reason: 'EOF' });
    },
    /** What her renderer says of a play of no queue. */
    hearsOf: (play_id: string, id: string, phase: string) => hear({ kind: 'message', message: { type: 'action_played', play_id, id, phase } }),
    /** Another restart before she has said where she is in the dance. */
    restartsAgain: () => {
      hear({ kind: 'restarting' });
      hear({ kind: 'lost', reason: 'EOF' });
    },
    hides: () => hear({ kind: 'hidden' }),
    /** What comes of the start: `current` with the character she is, or `failed`. */
    comes: async (kind: 'current' | 'failed' = 'current', id = 'si') => {
      if (kind === 'current') link.currentCharacter = id;
      hear({ kind: 'character', event: { kind, id, ...(kind === 'failed' && { reason: 'host_exit' }) } });
      for (let i = 0; i < 40; i += 1) await Promise.resolve();
    },
    resume: async () => (await call('dances.get') as { resume: string | null }).resume,
  };
}

/** A show with 3 seconds counted in, on the test's clock. */
function counted(t: TestContext, list: Saved) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const s = show({ count_in: 3, ...list });
  const turns = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
  return {
    ...s, turns,
    begin: async (start?: string) => {
      assert.deepEqual(await s.call('dances.play', start === undefined ? undefined : { start }), { ok: true });
      assert.deepEqual(s.played, []);
    },
    over: async () => {
      t.mock.timers.tick(3000);
      await turns();
    },
  };
}

test('shuffle plays every dance once a round, in a new order, no dance twice in a row, each made ready while the one before plays', async () => {
  const s = show({ loop: 'shuffle' });
  await s.call('dances.play');
  for (let i = 1; i < 40 * IDS.length; i += 1) {
    s.hears('started');
    s.hears('completed');
  }
  assert.deepEqual(s.made, s.played.slice(1));
  const rounds = Array.from({ length: 40 }, (_, i) => s.played.slice(i * IDS.length, (i + 1) * IDS.length));
  for (const r of rounds) assert.deepEqual([...r].sort(), IDS);
  assert.ok(new Set(rounds.map(String)).size > 1);
  assert.ok(new Set(rounds.map((r) => r[0])).size > 1);
  assert.ok(s.played.every((id, i) => id !== s.played[i - 1]));
});

test('shuffle from a dance the user picked starts with it', async () => {
  const s = show({ loop: 'shuffle' });
  for (let i = 0; i < 10; i += 1) await s.call('dances.play', { start: 'mmd_d' });
  assert.deepEqual(s.played, Array(10).fill('mmd_d'));
});

for (const [how, end] of [['another motion', (s) => s.hears('interrupted')], ['a refusal', (s) => s.hears('rejected')], ['her stop', (s) => void s.call('dances.stop')],
  ['a lost renderer', (s) => s.lost()], ['another character', (s) => { s.link.currentCharacter = 'cedar'; }]] as [string, (s: ReturnType<typeof show>) => void][])
  test(`a show ended by ${how} goes on from the dance it stopped at`, async () => {
    const s = show({});
    await s.call('dances.play');
    s.hears('completed');
    assert.equal(await s.resume(), null);
    end(s);
    // The user moved it to another place meanwhile.
    s.save({ items: ['mmd_c', 'mmd_b', 'mmd_a'] });
    const { now, resume } = await s.call('dances.get', undefined, 'stack') as DancesState;
    assert.deepEqual({ now, resume }, { now: null, resume: 'mmd_b' });
    assert.deepEqual(await s.call('dances.play', { resume: true }, 'stack'), { ok: true });
    s.hears('completed');
    assert.deepEqual(s.played, ['mmd_a', 'mmd_b', 'mmd_b', 'mmd_a']);
  });

test('nothing is left to go on with once a show ended by itself or its dance left the list', async () => {
  const s = show({ items: ['mmd_a', 'mmd_b'] });
  await s.call('dances.play');
  s.hears('interrupted');
  s.save({ items: ['mmd_b'] });
  assert.equal(await s.resume(), null);
  assert.deepEqual(await s.call('dances.play', { resume: true }), { ok: false, reason: 'empty' });
  await s.call('dances.play');
  s.hears('completed');
  assert.equal(await s.resume(), null);
});

test('a shuffled show that goes on plays only what its round still lacks', async () => {
  const s = show({ loop: 'shuffle' });
  await s.call('dances.play');
  s.hears('completed');
  s.hears('completed');
  s.hears('interrupted');
  await s.call('dances.play', { resume: true });
  assert.equal(s.played[3], s.played[2]);
  s.hears('completed');
  s.hears('completed');
  assert.deepEqual([...new Set(s.played)].sort(), IDS);
});

test('the strip skips to the dances beside the one that plays, in a shuffled round back to those it has played', async () => {
  const s = show({ loop: 'off' }), skip = (by: number) => s.call('dances.skip', by, 'stack');
  assert.equal(await skip(1), false);
  await s.call('dances.play');
  assert.deepEqual([await skip(-1), await skip(1), await skip(1), await skip(-1)], [false, true, true, true]);
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b', 'mmd_c', 'mmd_b']);
  s.hears('completed');
  assert.equal(s.played.at(-1), 'mmd_c', 'it goes on from there');

  s.save({ loop: 'all' });
  await s.call('dances.play');
  assert.equal(await skip(-1), true);
  assert.equal(s.played.at(-1), 'mmd_e');

  s.save({ loop: 'shuffle' });
  s.played.length = 0;
  await s.call('dances.play');
  assert.equal(await skip(-1), false);
  for (let i = 1; i < IDS.length; i += 1) await skip(1);
  assert.deepEqual([...s.played].sort(), IDS);
  await skip(-1);
  assert.equal(s.played.at(-1), s.played.at(-3));
});

test('removing the dance on stage keeps it playing through to its next playable neighbour', async () => {
  const s = show({});
  await s.call('dances.play', { ids: ['mmd_a', 'mmd_b', 'gone', 'mmd_bad', 'mmd_c'], start: 'mmd_b', from: 'favorites' });
  s.hears('started');
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_a', 'mmd_b'] });
  assert.equal((await s.get()).now, 'mmd_b');
  assert.deepEqual(s.sides(), { previous: false, next: true });
  assert.deepEqual(s.stops, []);
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_b', 'mmd_c']);
  s.hears('started');
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: IDS });
  assert.equal((await s.get()).now, 'mmd_c');
  s.hears('completed');
  assert.equal((await s.get()).now, null);
  assert.equal(await s.resume(), null);
});

test('play next during a show changes what is made ahead and uses the new speed only then', async () => {
  const s = show({});
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.change', { op: 'next', ids: ['mmd_e', 'mmd_a', 'mmd_e'] }, 'stack');
  await s.call('dances.change', { op: 'speed', speed: 0.5 });
  assert.deepEqual(s.made, ['mmd_b', 'mmd_e']);
  assert.deepEqual(s.played, ['mmd_a']);
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a', 'mmd_e']);
  assert.deepEqual(s.speeds, [1, 0.5]);
});

test('leaving one waits for the renderer to wrap, entering it holds the current dance', async () => {
  const s = show({ loop: 'one' });
  await s.call('dances.play');
  s.hears('started');
  s.progress(4);
  await s.call('dances.change', { op: 'loop', loop: 'off' });
  s.progress(9.9);
  assert.deepEqual(s.stops, []);
  assert.deepEqual(s.played, ['mmd_a']);
  s.progress(0.1);
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b']);
  s.hears('started');
  await s.call('dances.change', { op: 'loop', loop: 'one' });
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b', 'mmd_b']);
  assert.deepEqual(s.loops, [true, false, true]);
  s.hears('started');
  await s.call('dances.change', { op: 'loop', loop: 'single' });
  s.progress(9.9);
  s.progress(0.1);
  assert.equal(s.stops.at(-1), 'play-3');
  assert.equal((await s.get()).now, null);
});

test('two windows editing together keep both changes and see starts and ends across windows', async () => {
  const s = show({ loop: 'single' });
  await s.call('dances.onChange', 1, 'stack');
  await Promise.all([
    s.call('dances.change', { op: 'add', to: 'favorites', ids: ['mmd_a'] }),
    s.call('dances.change', { op: 'add', to: 'favorites', ids: ['mmd_b'] }, 'stack'),
  ]);
  assert.deepEqual(s.states.map((state) => state.favorites), [[], ['mmd_a'], ['mmd_a', 'mmd_b']]);
  await s.call('dances.play', { ids: ['mmd_b', 'mmd_a', 'mmd_b'], from: 'favorites' });
  assert.deepEqual((await s.get()).played, {});
  s.hears('started');
  assert.equal(s.states.at(-1)!.now, 'mmd_b');
  assert.ok(s.states.at(-1)!.played.mmd_b > 0);
  s.hears('completed');
  assert.equal(s.states.at(-1)!.now, null);
  const config = JSON.parse(readFileSync(s.path, 'utf8'));
  assert.deepEqual(config.motion_playlist, { items: ['mmd_b', 'mmd_a'], from: 'favorites', loop: 'single', speed: 1, count_in: 0 });
  assert.deepEqual(config.dance_lists.played, s.states.at(-1)!.played);
});

test('changedShelf move keeps queue order, next keeps the player in place and undo takes both back across windows', async () => {
  const s = show({});
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  const shelf = { ...EMPTY_SHELF, queue: IDS, loop: 'off' as const };
  const move = { op: 'move' as const, in: 'queue', ids: ['mmd_e', 'mmd_c'], before: 'mmd_b' };
  const moved = changedShelf(shelf, move, 'mmd_b');
  assert.deepEqual(moved.queue, ['mmd_a', 'mmd_c', 'mmd_e', 'mmd_b', 'mmd_d']);
  const unmove = await s.call('dances.change', move);
  assert.deepEqual((await s.get()).queue, moved.queue);
  const next = { op: 'next' as const, ids: ['mmd_c', 'mmd_b', 'mmd_a'] };
  const queued = changedShelf(moved, next, 'mmd_b');
  assert.deepEqual(queued.queue, ['mmd_e', 'mmd_b', 'mmd_c', 'mmd_a', 'mmd_d']);
  const unqueue = await s.call('dances.change', next, 'stack');
  assert.deepEqual((await s.get()).queue, queued.queue);
  assert.equal(changedShelf({ ...shelf, from: 'favorites' }, { op: 'remove', from: 'queue', ids: IDS }, null).from, null, 'an emptied queue comes from no list');
  await s.call('dances.change', unqueue);
  assert.deepEqual((await s.get()).queue, moved.queue);
  await s.call('dances.change', unmove);
  assert.deepEqual((await s.get()).queue, IDS);
  s.hears('completed');
  assert.equal(s.played.at(-1), 'mmd_c');
});

test('the shared lists preserve other settings and reject bad edits or an unreadable file without writing', async () => {
  const s = show({});
  writeFileSync(s.path, '{"python":"/py"}');
  for (const bad of [{ op: 'speed', speed: NaN }, { op: 'loop', loop: 'repeat' }, { op: 'next', ids: [''] },
    { op: 'rename', list: 'mine', name: ' ' }, { op: 'replace', queue: IDS, from: null },
    { op: 'undo', before: EMPTY_SHELF, after: {} }, { op: 'undo', before: EMPTY_SHELF, after: { ...EMPTY_SHELF, lists: [{}] } }]) {
    assert.equal((await s.call('dances.change', bad) as { code: string }).code, 'invalid_args');
  }
  assert.equal(readFileSync(s.path, 'utf8'), '{"python":"/py"}');
  await s.call('dances.change', { op: 'create', id: 'mine', name: ' My songs ', ids: IDS });
  s.link.currentCharacter = 'cedar';
  assert.deepEqual((await s.get()).lists, [{ id: 'mine', name: 'My songs', items: IDS }]);
  assert.equal(JSON.parse(readFileSync(s.path, 'utf8')).python, '/py');
  writeFileSync(s.path, '{');
  for (const op of ['dances.get', 'dances.change']) {
    assert.equal((await s.call(op, op === 'dances.get' ? undefined : { op: 'delete', list: 'mine' }) as { code: string }).code, 'op_failed');
  }
  assert.equal(readFileSync(s.path, 'utf8'), '{');
});

test('a dance keeps a look and a first view of its own, which go to her while she does it, beside what the lists have', async () => {
  const s = show({}), own = () => s.get().then(({ looks, views }) => ({ looks, views }));
  const look = { 'rnd.glow': 1.5, 'rnd.filter': 'warm' }, view = { shot: 'half', fov: 45, turn: 390, tilt: 100, zoom: 3, pan: [0, 0.5], aspect: 1.6 };
  for (const bad of [{ op: 'look', id: 'mmd_a', look: { 'rnd.aa': 'taa' } }, { op: 'look', id: 'mmd_a', look: { 'rnd.glow': [] } }, { op: 'look', id: '', look }, { op: 'look', id: 'mmd_a' },
    { op: 'view', id: 'mmd_a', view: { ...view, shot: 'side' } }, { op: 'view', id: 'mmd_a', view: { ...view, pan: [0] } }]) {
    assert.equal((await s.call('dances.change', bad) as { code: string }).code, 'invalid_args', JSON.stringify(bad));
  }
  await s.call('dances.change', { op: 'look', id: 'mmd_a', look });
  s.link.actionProgress = { id: 'mmd_a', paused: false };
  await s.call('dances.change', { op: 'view', id: 'mmd_a', view });
  const kept = { shot: 'half', fov: 45, turn: 30, tilt: 80, zoom: 2, pan: [0, 0.5], aspect: 1.6 };
  assert.deepEqual([await own(), s.controls, s.looked()], [{ looks: { mmd_a: look }, views: { mmd_a: kept } }, [{ op: 'view', view: kept }], 1]);
  await s.call('dances.play', { start: 'mmd_a' });
  s.hears('started');
  await s.call('dances.change', { op: 'add', to: 'favorites', ids: ['mmd_a'] });
  await s.call('dances.change', { op: 'view', id: 'mmd_b', view });
  assert.deepEqual([(await own()).looks, s.controls.length], [{ mmd_a: look }, 1], 'not of a dance she does not do');
  for (const change of [{ op: 'look', id: 'mmd_a', look: null }, { op: 'view', id: 'mmd_a', view: null }, { op: 'view', id: 'mmd_b', view: null }]) await s.call('dances.change', change);
  assert.deepEqual([await own(), s.controls.at(-1), s.looked()], [{ looks: {}, views: {} }, { op: 'view', view: null }, 2]);
  // Through the camera the dance has, the place only waits: her picture stays.
  const moved = s.controls.length;
  s.dances.list = async () => ({ entries: [{ id: 'mmd_a', has_camera: true, use_camera: true, failed: {} }] });
  for (const to of [view, null]) await s.call('dances.change', { op: 'view', id: 'mmd_a', view: to });
  await settle();
  assert.equal(s.controls.length, moved);
});

test('a dance played alone before any queue opens goes into the same history', async () => {
  const s = show({});
  await s.call('avatar.playAction', 'mmd_d');
  const state = await s.get();
  assert.ok(state.played.mmd_d > 0);
  assert.equal(state.now, null);
});

test('a start that came to nothing leaves no limit to the next one', async () => {
  for (const [how, end] of [['a stop', (s) => s.call('dances.stop')], ['a stop on the desktop', (s) => s.call('avatar.stopAction')],
    ['a failure', async (s) => {
      const { playListed } = s.link;
      s.link.playListed = () => { throw new Error('ENOENT'); };
      await s.call('dances.change', { op: 'countIn', seconds: 0 });
      await s.call('dances.play');
      s.link.playListed = playListed;
    }], ['another character', (s) => s.comes('current', 'pelica')], ['a renderer that ended', async (s) => s.lost()],
    ['a dance played alone', (s) => s.call('avatar.playAction', 'mmd_e')], ['a queue emptied', (s) => s.call('dances.change', { op: 'remove', from: 'queue', ids: IDS })],
    ['a start that finds no library', async (s) => {
      s.dances.list = async () => { throw new Error('no library'); };
      await s.call('dances.play');
    }]] as [string, (s: ReturnType<typeof show>) => Promise<unknown>][]) {
    const s = show({});
    await s.call('dances.onChange', 1);
    await s.call('dances.change', { op: 'left', count: 1 });
    await s.call('dances.change', { op: 'countIn', seconds: 3 });
    await s.call('dances.play');
    await end(s);
    assert.deepEqual([(await s.get()).left, s.states.at(-1)!.left, s.states.at(-1)!.coming], [null, null, null], how);
  }
});

test('a limit holds for the show it was set for: kept by a stop before it and by another start of it, gone with a start that is stopped', async () => {
  const s = show({ count_in: 3 });
  await s.call('dances.change', { op: 'left', count: 2 });
  await s.call('dances.stop');
  await s.call('dances.play');
  await s.call('dances.play', { start: 'mmd_b' });
  assert.deepEqual([(await s.get()).left, (await s.get()).coming], [2, 'mmd_b']);
  await s.call('dances.stop');
  await s.call('dances.change', { op: 'left', count: 2 });
  const starting = s.call('dances.play');
  await s.call('dances.stop');
  await starting;
  assert.equal((await s.get()).left, null);
});

test('a stop or newer start while the library loads cancels the older start', async () => {
  const s = show({});
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof s.dances.list>>>();
  const list = s.dances.list;
  s.dances.list = () => pending.promise;
  const first = s.call('dances.play');
  await s.call('dances.stop', undefined, 'stack');
  pending.resolve(await list());
  assert.deepEqual(await first, { ok: false, reason: 'called_off' });
  const second = s.call('dances.play');
  await s.call('dances.play', { start: 'mmd_d' }, 'stack');
  assert.deepEqual(await second, { ok: false, reason: 'called_off' });
  assert.deepEqual(s.played, ['mmd_d']);
});

test('an undo keeps what another window saved since', async () => {
  const s = show({});
  const undo = await s.call('dances.change', { op: 'next', ids: ['mmd_e'] });
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] }, 'stack');
  await s.call('dances.change', { op: 'create', id: 'mine', name: 'x', ids: ['mmd_a'] }, 'stack');
  await s.call('dances.change', undo);
  const { queue, lists } = await s.get();
  assert.deepEqual([queue, lists], [['mmd_a', 'mmd_c', 'mmd_d', 'mmd_e'], [{ id: 'mine', name: 'x', items: ['mmd_a'] }]]);
});

test('a play waits for no change: the two asked for together are made in order, and a stop right after ends it', async () => {
  for (const stop of [(s: ReturnType<typeof show>) => s.key('stop'), (s: ReturnType<typeof show>) => s.call('avatar.stopAction')]) {
    const s = show({});
    const change = s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] }), play = s.call('dances.play', { start: 'mmd_a' });
    await stop(s);
    await change;
    assert.deepEqual(await play, { ok: false, reason: 'called_off' });
    assert.deepEqual([s.played, (await s.get()).queue], [[], ['mmd_a', 'mmd_c', 'mmd_d', 'mmd_e']]);
  }
});

test('a change of the queue asked for while a play loads the library is made to the queue it brings, or to the old one when the play is stopped', async () => {
  for (const stopped of [false, true]) {
    const s = show({}), pending = Promise.withResolvers<Awaited<ReturnType<typeof s.dances.list>>>(), library = await s.dances.list();
    s.dances.list = () => pending.promise;
    const play = s.call('dances.play', { ids: ['mmd_a', 'mmd_b', 'mmd_c'], from: 'all', start: 'mmd_a' });
    const next = s.call('dances.change', { op: 'next', ids: ['mmd_e'] }), add = s.call('dances.change', { op: 'add', to: 'queue', ids: ['mmd_d'] }, 'stack');
    if (stopped) {
      await s.key('stop');
      const undo = await next;
      await add;
      assert.deepEqual((await s.get()).queue, ['mmd_e', 'mmd_a', 'mmd_b', 'mmd_c', 'mmd_d']);
      await s.call('dances.change', undo);
      assert.deepEqual((await s.get()).queue, IDS);
    }
    pending.resolve(library);
    assert.deepEqual(await play, stopped ? { ok: false, reason: 'called_off' } : { ok: true });
    if (stopped) continue;
    const undo = await next;
    await add;
    assert.deepEqual((await s.get()).queue, ['mmd_a', 'mmd_e', 'mmd_b', 'mmd_c', 'mmd_d']);
    await s.call('dances.change', undo);
    assert.deepEqual((await s.get()).queue, ['mmd_a', 'mmd_b', 'mmd_c', 'mmd_d']);
  }
});

test('a play whose renderer is lost or whose character changes while the library loads says that she did not take it', async () => {
  for (const ends of [(s: ReturnType<typeof show>) => s.lost(), (s: ReturnType<typeof show>) => s.comes('current', 'other')]) {
    const s = show({}), pending = Promise.withResolvers<Awaited<ReturnType<typeof s.dances.list>>>(), library = await s.dances.list();
    s.dances.list = () => pending.promise;
    const play = s.call('dances.play');
    await ends(s);
    pending.resolve(library);
    assert.deepEqual([await play, s.played], [{ ok: false, reason: 'not_started' }, []]);
  }
});

test('unchanged moves, play next and undo leave the saved queue untouched', async () => {
  const s = show({}), original = readFileSync(s.path, 'utf8');
  const shelf = await s.get();
  assert.equal(shelf.from, null);
  for (const change of [{ op: 'move', in: 'queue', ids: ['mmd_a'], before: 'mmd_b' },
    { op: 'next', ids: ['mmd_a'] }, { op: 'undo', before: shelf, after: shelf }]) {
    await s.call('dances.change', change);
    assert.equal(readFileSync(s.path, 'utf8'), original);
  }
});

test('skipping a playing dance tells the other window it ended while the next one loads', async () => {
  const s = show({});
  await s.call('dances.onChange', 1, 'stack');
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.skip', 1);
  s.hears('started');
  assert.deepEqual(s.states.map((state) => state.now), [null, null, 'mmd_a', null, 'mmd_b']);
});

test('adding to the end after removing the last dance on stage still extends the show', async () => {
  const s = show({ items: ['mmd_a', 'mmd_b'] });
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] });
  await s.call('dances.change', { op: 'add', to: 'queue', ids: ['mmd_c'] });
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_b', 'mmd_c']);
});

test('a change of the queue, and its undo, keep a saved list whose name is longer than the page allows', async () => {
  const s = show({}), name = 'n'.repeat(65);
  writeFileSync(s.path, JSON.stringify({ motion_playlist: { items: IDS }, dance_lists: { lists: [{ id: 'l', name, items: ['mmd_a'] }] } }));
  await s.call('dances.change', await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] }));
  assert.deepEqual((await s.get()).queue, IDS);
  assert.deepEqual((JSON.parse(readFileSync(s.path, 'utf8')) as { dance_lists: { lists: unknown[] } }).dance_lists.lists, [{ id: 'l', name, items: ['mmd_a'] }]);
});

test('a malformed play request cannot start or replace the saved queue', async () => {
  const s = show({});
  for (const bad of [null, { queue: [] }, { ids: [''] }, { ids: IDS, from: 1 }, { start: 0 }, { resume: false }, { ids: [], resume: true }]) {
    assert.equal((await s.call('dances.play', bad, 'stack') as { code: string }).code, 'invalid_args');
  }
  assert.deepEqual(s.played, []);
  assert.deepEqual((await s.get()).queue, IDS);
});

test('a dance that cannot be made for her gives way to the one after it; a queue of only such ends', async () => {
  const s = show({ loop: 'all' });
  await s.call('dances.play');
  s.hears('rejected', 'dance_not_made');
  assert.deepEqual(s.played, IDS.slice(0, 2));
  for (const _ of IDS.slice(1)) s.hears('rejected', 'dance_not_made');
  assert.deepEqual(s.played, IDS);
  assert.equal((await s.get()).now, null);
});

test('a dance that cannot be made gives way to the next also while the one before it still plays, not to a play of the user', async () => {
  for (const own of [false, true]) {
    const s = show({});
    await s.call('dances.play');
    s.hears('started');
    s.link.livePlays = [{ playId: 'play-1', id: 'mmd_a' }];
    await s.call('dances.skip', 1);
    s.link.waits = own;
    s.hears('rejected', 'dance_not_made');
    assert.deepEqual(s.played, own ? ['mmd_a', 'mmd_b'] : ['mmd_a', 'mmd_b', 'mmd_c']);
  }
});

test('the library read again does not bring back a dance that could not be made; the show ends once each has failed', async () => {
  const s = show({ items: IDS.slice(0, 2), loop: 'all' });
  await s.call('dances.play');
  for (let i = 0; i < 4; i++) {
    s.hears('rejected', 'dance_not_made');
    await s.changed();
  }
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b']);
});

test('a dance taken out while it is made and then not made gives way to the one after its place', async () => {
  const s = show({ loop: 'all' });
  await s.call('dances.play', { start: 'mmd_b' });
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] });
  s.hears('rejected', 'dance_not_made');
  assert.deepEqual(s.played, ['mmd_b', 'mmd_c']);
});

test('a part that repeats is no end of the dance, whichever way the repeat was left', async () => {
  const s = show({ loop: 'one' });
  await s.call('dances.play');
  s.hears('started');
  s.progress(3);
  await s.call('dances.change', { op: 'loop', loop: 'all' });
  s.progress(6);
  s.progress(2);
  assert.deepEqual(s.played, ['mmd_a']);
  s.progress(9.9);
  s.progress(0.1);
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b']);
});

test('a stop while the next dance is made ends the one on stage too', async () => {
  for (const op of ['dances.stop', 'avatar.stopAction']) {
    const s = show({});
    await s.call('dances.play');
    s.hears('started');
    await s.call('dances.skip', 1);
    s.link.livePlays = [{ playId: 'play-1', id: 'mmd_a' }, { playId: 'play-2', id: 'mmd_b' }];
    await s.call(op);
    assert.deepEqual([...new Set(s.stops)].sort(), ['play-1', 'play-2'], op);
    assert.equal(await s.resume(), 'mmd_b');
  }
});

test('a stop or an action of its own while the library loads cancels the start', async () => {
  for (const [op, arg] of [['avatar.stopAction'], ['avatar.playAction', 'mmd_e']] as const) {
    const s = show({}), starting = s.call('dances.play');
    await s.call(op, arg);
    assert.deepEqual(await starting, { ok: false, reason: 'called_off' });
    assert.deepEqual(s.played, []);
  }
});

test('shuffled, the dances put next come next, the latest first, danced already or not', async () => {
  const s = show({ loop: 'shuffle' });
  await s.call('dances.play', { start: 'mmd_a' });
  s.hears('started');
  s.hears('completed');
  s.hears('started');
  const [, second] = s.played, fresh = IDS.find((id) => id !== 'mmd_a' && id !== second)!;
  await s.call('dances.change', { op: 'next', ids: [fresh] });
  await s.call('dances.change', { op: 'next', ids: ['mmd_a'] });
  s.hears('completed');
  s.hears('completed');
  assert.deepEqual(s.played.slice(2), ['mmd_a', fresh]);
});

test('a dance put next follows this pass of a repeated one, or the only one asked for, and the way of playing holds for it', async () => {
  const one = show({ loop: 'one' });
  await one.call('dances.play');
  one.hears('started');
  await one.call('dances.change', { op: 'next', ids: ['mmd_c'] });
  assert.deepEqual(one.made, ['mmd_c']);
  one.progress(9.9);
  one.progress(0.1);
  assert.deepEqual([one.played, one.stops], [['mmd_a', 'mmd_c'], ['play-1']]);
  one.hears('started');
  one.progress(9.9);
  one.progress(0.1);
  assert.deepEqual(one.played, ['mmd_a', 'mmd_c']);

  const single = show({ loop: 'single' });
  await single.call('dances.play');
  single.hears('started');
  await single.call('dances.change', { op: 'next', ids: ['mmd_c'] });
  single.hears('completed');
  single.hears('started');
  single.hears('completed');
  assert.deepEqual(single.played, ['mmd_a', 'mmd_c']);
  assert.equal((await single.get()).now, null);
});

test('a dance cut by a restart that was asked for goes on from where it was once she is back, and the queue after it', async () => {
  const s = show({ loop: 'all' });
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  await s.call('dances.change', { op: 'left', count: 3 });
  s.restarts(41, { paused: true, rate: 1.5, part: [40, 50] });
  const waiting = await s.get();
  assert.deepEqual([waiting.now, waiting.coming, waiting.resume], [null, 'mmd_b', null], 'the pages still have a dance to stop');
  await s.comes();
  assert.deepEqual([s.played, s.from.at(-1), s.speeds.at(-1)], [['mmd_b', 'mmd_b'], 41.5, 1.5]);
  assert.deepEqual(s.controls, []);
  s.hears('started');
  assert.equal(s.held.at(-1), true, 'no sound before the user goes on with it');
  assert.deepEqual(s.controls, [{ op: 'loop', part: [40, 50] }]);
  assert.equal((await s.get()).left, 3);
  s.hears('completed');
  assert.deepEqual([s.played.at(-1), s.from.at(-1), s.held.at(-1), s.speeds.at(-1)], ['mmd_c', 0, false, 1], 'the next one as the queue has it');
  s.hears('started');
  assert.equal(s.controls.length, 1);
});

test('a dance taken out of the queue while she does it goes on after such a restart too, and then the queue from its place', async () => {
  for (const when of ['before', 'while'] as const) {
    const s = show({ items: ['mmd_a', 'mmd_b', 'mmd_c'] });
    await s.call('dances.play', { start: 'mmd_b' });
    s.hears('started');
    const out = () => s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] });
    if (when === 'before') await out();
    s.restarts(41);
    if (when === 'while') await out();
    await s.comes();
    assert.deepEqual([s.played, s.from.at(-1)], [['mmd_b', 'mmd_b'], 41.5], when);
    s.hears('started');
    s.hears('completed');
    assert.deepEqual(s.played, ['mmd_b', 'mmd_b', 'mmd_c'], when);
  }
});

test('a dance played alone goes on after such a restart too', async () => {
  const s = show({});
  await s.call('dances.onChange', 1);
  await s.call('avatar.playAction', 'mmd_d');
  s.restarts(12, { playId: 'solo-1', id: 'mmd_d', paused: true });
  assert.equal(s.states.at(-1)?.coming, 'mmd_d', 'the pages are told');
  await s.comes();
  assert.deepEqual([s.solo, s.played, s.controls], [[['mmd_d', 0, false], ['mmd_d', 12.5, true]], [], []]);
  s.progress(12.5, null, 'solo-2');
  assert.equal((await s.get()).coming, null, 'on stage');
});

test('it goes on after each of several restarts, until she has said where she is in it', async () => {
  const s = show({ loop: 'all' });
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  s.restarts(41, { paused: true });
  await s.comes();
  s.restartsAgain();
  assert.equal((await s.get()).coming, 'mmd_b');
  await s.comes();
  assert.deepEqual([s.played, s.from], [['mmd_b', 'mmd_b', 'mmd_b'], [0, 41.5, 41.5]], 'sent, not started');
  s.hears('started');
  s.restartsAgain();
  await s.comes();
  assert.deepEqual([s.played.length, s.from.at(-1)], [4, 41.5], 'started, without a place yet');
  s.hears('started');
  assert.deepEqual(s.held, [false, true, true, true]);
  s.progress(41.5);
  s.lost();
  await s.comes();
  assert.equal(s.played.length, 4, 'a renderer that ended on its own');
  const alone = show({});
  await alone.call('avatar.playAction', 'mmd_d');
  alone.restarts(12, { playId: 'solo-1', id: 'mmd_d' });
  await alone.comes();
  alone.restartsAgain();
  await alone.comes();
  assert.deepEqual(alone.solo, [['mmd_d', 0, false], ['mmd_d', 12.5, false], ['mmd_d', 12.5, false]]);
  alone.progress(12.5, null, 'solo-3');
});

test('a dance that goes on can be stopped before it starts, and a renderer that ends on its own in it gets it no second time', async () => {
  const s = show({});
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  s.restarts(41);
  await s.comes();
  await s.call('avatar.stopAction');
  assert.deepEqual([s.stops, (await s.get()).coming], [['play-2'], null]);
  const crashes = show({});
  await crashes.call('dances.play', { start: 'mmd_b' });
  crashes.hears('started');
  crashes.restarts(41);
  await crashes.comes();
  crashes.lost();
  await crashes.comes();
  assert.deepEqual([crashes.played.length, (await crashes.get()).coming], [2, null]);
});

test('a dance another program asked for ends with the restart, for the program as for her', async () => {
  const s = show({});
  await s.get();
  assert.deepEqual(await s.asks('play', 'mmd_d'), { request_id: 'play', ok: true });
  s.hears('started');
  s.restarts(12);
  assert.equal((await s.get()).coming, null);
  await s.comes();
  assert.deepEqual([s.played, s.solo], [['mmd_d'], []]);
  assert.deepEqual(await s.asks('stop'), { request_id: 'stop', ok: false, reason: 'not_dancing' });
});

test('it does not go on once the user stopped it or another dance was asked for meanwhile, she did not start or is another, nor after a crash', async () => {
  const ways: [string, (s: ReturnType<typeof show>) => unknown][] = [
    ['stopped on the page', (s) => s.call('dances.stop')],
    ['stopped on the desktop', (s) => s.call('avatar.stopAction')],
    ['stopped by its key', (s) => s.key('stop')],
    ['hidden', (s) => s.hides()],
    ['did not start', (s) => s.comes('failed')],
    ['is another', (s) => s.comes('current', 'pelica')],
  ];
  for (const [way, act] of ways) {
    const s = show({});
    await s.call('dances.play', { start: 'mmd_b' });
    s.hears('started');
    s.restarts(41);
    await act(s);
    assert.equal((await s.get()).coming, null, way);
    await s.comes();
    assert.deepEqual(s.played, ['mmd_b'], way);
  }
  const s = show({});
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  s.lost();
  await s.comes();
  assert.deepEqual(s.played, ['mmd_b'], 'a renderer that crashed in it could do so again');
});

for (const loop of ['off', 'single', 'one', 'shuffle'] as const)
  test(`while she restarts the queue and its timer change around the dance that goes on: ${loop}`, async () => {
    const s = show({ loop });
    await s.call('dances.play', { start: 'mmd_b' });
    s.hears('started');
    await s.call('dances.change', { op: 'left', count: 5 });
    s.restarts(41);
    await s.call('dances.change', { op: 'next', ids: ['mmd_e'] });
    await s.call('dances.change', { op: 'left', count: 2 });
    assert.equal(await s.call('dances.skip', 1), false);
    const { queue, left, coming } = await s.get();
    assert.deepEqual([queue, left, coming], [['mmd_a', 'mmd_b', 'mmd_e', 'mmd_c', 'mmd_d'], 2, 'mmd_b']);
    await s.comes();
    s.hears('started');
    s.hears('completed');
    s.hears('started');
    assert.deepEqual([s.played, (await s.get()).left], [['mmd_b', 'mmd_b', 'mmd_e'], 1]);
    s.hears('completed');
    assert.equal(s.played.length, 3);
  });

test('a dance the user stopped, or that was over, before the restart does not go on', async () => {
  const s = show({});
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  s.link.livePlays = [{ playId: 'play-1', id: 'mmd_b' }];
  await s.call('avatar.stopAction');
  s.restarts(21);
  assert.deepEqual([(await s.get()).coming, await s.resume()], [null, 'mmd_b']);
  await s.comes();
  assert.deepEqual(s.played, ['mmd_b']);
  for (const way of ['dances.stop', 'avatar.stopAction', 'completed'] as const) {
    const alone = show({});
    await alone.call('avatar.playAction', 'mmd_d');
    alone.link.livePlays = [{ playId: 'solo-1', id: 'mmd_d' }];
    if (way !== 'completed') await alone.call(way);
    alone.restarts(21, { playId: 'solo-1', id: 'mmd_d' }, () => { if (way === 'completed') alone.hearsOf('solo-1', 'mmd_d', way); });
    await alone.comes();
    assert.equal(alone.solo.length, 1, way);
  }
});

test('a restart while the next dance is made goes on with that one, from its start', async () => {
  const s = show({});
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  await s.call('dances.skip', 1);
  s.restarts(41, { playId: 'play-1', id: 'mmd_b' });
  assert.equal((await s.get()).coming, 'mmd_c');
  await s.comes();
  s.hears('started');
  s.hears('completed');
  assert.deepEqual([s.played, s.from, s.solo], [['mmd_b', 'mmd_c', 'mmd_c', 'mmd_d'], [0, 0, 0, 0], []]);
});

test('a repeated dance that goes on just before its end is over as it wraps', async () => {
  const s = show({ loop: 'one' });
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.change', { op: 'left', count: 1 });
  s.restarts(9.49);
  await s.comes();
  s.hears('started');
  s.progress(0.03);
  assert.deepEqual([s.stops, (await s.get()).now], [['play-2'], null]);
});

test('a dance whose files are gone once she is back ends the queue, which says so', async () => {
  const s = show({});
  await s.call('dances.onChange', 1);
  await s.call('dances.play', { start: 'mmd_b' });
  s.hears('started');
  s.restarts(41);
  s.link.playListed = () => { throw new Error('ENOENT'); };
  await s.comes();
  const { coming, resume, refused } = s.states.at(-1)!;
  assert.deepEqual([coming, resume, refused], [null, 'mmd_b', { id: 'mmd_b', reason: 'not_started' }]);
});

test('the queue leaves the stage to a dance the user picked on its own that is still being made', async () => {
  const s = show({});
  await s.call('dances.play');
  s.hears('started');
  s.link.waits = true;
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a']);
  assert.equal(await s.resume(), 'mmd_b');
});

test('put next after the dance on stage was taken out goes on from its place', async () => {
  const s = show({ items: IDS.slice(0, 4) });
  await s.call('dances.play', { start: 'mmd_c' });
  s.hears('started');
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_c'] });
  await s.call('dances.change', { op: 'next', ids: ['mmd_e'] });
  assert.deepEqual((await s.get()).queue, ['mmd_a', 'mmd_b', 'mmd_e', 'mmd_d']);
  s.hears('completed');
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_c', 'mmd_e', 'mmd_d']);
});

test('going on from where it stopped is told at once', async () => {
  const s = show({});
  await s.call('dances.onChange', 1);
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.stop');
  assert.equal(s.states.at(-1)?.resume, 'mmd_a');
  await s.call('dances.play', { resume: true });
  assert.equal(s.states.at(-1)?.resume, null);
});

test('of two reads of a changed library the later one counts, whichever ends first', async () => {
  const s = show({});
  await s.call('dances.play');
  const reads: ((ids: string[]) => void)[] = [];
  s.dances.list = () => new Promise((done) => { reads.push((ids) => done({ entries: ids.map((id) => ({ id, failed: {} })) })); });
  const older = s.changed(), newer = s.changed();
  reads[1]!(['mmd_a', 'mmd_c']);
  await newer;
  reads[0]!(IDS);
  await older;
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a', 'mmd_c']);
});

test('a play time is written beside lists the shell cannot read, which stay', async () => {
  const s = show({}), lists = [{ id: 'l1', name: 'x'.repeat(65), items: ['mmd_a'] }];
  writeFileSync(s.path, JSON.stringify({ ...JSON.parse(readFileSync(s.path, 'utf8')), dance_lists: { lists } }));
  await s.call('dances.play');
  s.hears('started');
  const saved = JSON.parse(readFileSync(s.path, 'utf8')).dance_lists;
  assert.deepEqual(saved.lists, lists);
  assert.deepEqual(Object.keys(saved.played), ['mmd_a']);
});

test('undoing the list the queue came from leaves the queue without a source', () => {
  const list = { id: 'l1', name: 'x', items: ['mmd_a'] };
  const shelf = { ...EMPTY_SHELF, queue: ['mmd_a'], from: 'l1', lists: [list] };
  const undo = danceUndo(EMPTY_SHELF, { ...EMPTY_SHELF, lists: [list] })!;
  assert.deepEqual(changedShelf(shelf, undo, null), { ...EMPTY_SHELF, queue: ['mmd_a'] });
});

test('one step back at the end of a shuffled round leaves the steps before it', async () => {
  // Which dance opens the next round is drawn: often enough it is the one stepped back to.
  for (let i = 0; i < 40; i++) {
    const s = show({ loop: 'shuffle', items: IDS.slice(0, 3) });
    await s.call('dances.play');
    s.hears('completed');
    s.hears('completed');
    await s.call('dances.skip', -1);
    assert.equal(s.sides().previous, true);
  }
});

test('a dance on repeat with a part of its own is over once a pass where that part ends', async () => {
  const s = show({ loop: 'one', items: ['mmd_a', 'mmd_b'] });
  s.dances.list = async () => ({ entries: [{ id: 'mmd_a', trim: [3, 8], failed: {} }, { id: 'mmd_b', failed: {} }] });
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.change', { op: 'loop', loop: 'off' });
  for (const t of [3.2, 7.9]) s.progress(t);
  assert.deepEqual(s.played, ['mmd_a']);
  s.progress(3.1);
  assert.deepEqual([s.stops, s.played], [['play-1'], ['mmd_a', 'mmd_b']]);
});

test('the queue stops after as many dances as asked for, passes of a repeated one too, and goes on from the next', async () => {
  const s = show({ loop: 'all' }), left = async () => (await s.get()).left;
  await s.call('dances.change', { op: 'left', count: 2 });
  await s.call('dances.play');
  s.hears('started');
  s.hears('completed');
  assert.deepEqual([await left(), s.played.length], [1, 2]);
  s.hears('started');
  s.hears('completed');
  assert.deepEqual([await left(), s.played.length, await s.resume()], [null, 2, 'mmd_c']);

  const one = show({ loop: 'one' });
  await one.call('dances.play');
  one.hears('started');
  await one.call('dances.change', { op: 'left', count: 2 });
  for (const t of [9.8, 0.2, 9.8]) one.progress(t);
  assert.deepEqual([(await one.get()).left, one.stops], [1, []]);
  one.progress(0.2);
  assert.deepEqual([(await one.get()).now, one.stops], [null, ['play-1']]);
});

test('a dance is counted in only while none is on the desktop, the call that asked for it answered at once, and a stop meanwhile leaves it out', async (t) => {
  const s = counted(t, {});
  await s.begin('mmd_b');
  assert.deepEqual([(await s.get()).coming, (await s.get()).startsAt, s.made], ['mmd_b', 3000, ['mmd_b']]);
  await s.call('dances.stop');
  await s.over();
  assert.deepEqual([(await s.get()).coming, s.played], [null, []]);
  await s.begin('mmd_b');
  await s.over();
  assert.deepEqual(s.played, ['mmd_b']);
  s.hears('started');
  await s.call('dances.play', { start: 'mmd_a' });
  assert.deepEqual(s.played, ['mmd_b', 'mmd_a']);
});

test('every window and the bar hear which dance is counted in or made, and why none came of it', async (t) => {
  const s = counted(t, { count_in: 0 });
  await s.call('dances.onChange', 1);
  const told = async (of: Partial<DancesState>, bar: ReturnType<typeof countedIn> = null) => {
    const state = await s.get();
    assert.deepEqual([s.states.at(-1), s.bars.at(-1)], [state, bar]);
    for (const key of Object.keys(of) as (keyof DancesState)[]) assert.deepEqual(state[key], of[key], key);
  };
  await s.call('dances.play');
  await told({ now: null, coming: 'mmd_a', refused: null });
  s.bars.length = 0;
  s.hears('rejected', 'busy');
  await told({ coming: null, refused: { id: 'mmd_a', reason: 'busy' } });
  await s.call('dances.play');
  await told({ coming: 'mmd_a', refused: null });
  await s.call('dances.stop');

  await s.call('dances.change', { op: 'countIn', seconds: 3 });
  const at = Date.now() + 3000;
  await s.call('dances.play');
  await told({ coming: 'mmd_a', startsAt: at }, { id: 'mmd_a', at });
  await s.over();
  await told({ coming: 'mmd_a', startsAt: null });
  await s.call('dances.stop');

  await s.call('dances.play');
  s.dances.list = async () => ({ entries: [] });
  await s.over();
  await told({ coming: null, startsAt: null, refused: { id: 'mmd_a', reason: 'empty' } });
  await s.call('dances.change', { op: 'left', count: 1 });

  s.dances.list = async () => ({ entries: IDS.map((id) => ({ id, failed: {} })) });
  await s.call('dances.play');
  s.dances.list = async () => { throw new Error('no library'); };
  await s.over();
  await told({ coming: null, startsAt: null, left: null, refused: { id: 'mmd_a', reason: 'not_started' } });

  s.dances.list = async () => ({ entries: IDS.map((id) => ({ id, failed: {} })) });
  await s.call('dances.play');
  await s.call('dances.change', { op: 'remove', from: 'queue', ids: IDS });
  await s.turns();
  await told({ coming: null, startsAt: null });
});

test('a changed library is told at once, and what it leaves beside the dance on stage once it is read', async () => {
  const s = show({ items: ['mmd_a', 'mmd_b'] });
  await s.call('dances.onChange', 1);
  await s.changed();
  assert.equal(s.states.at(-1)!.library, 1);
  await s.call('dances.play');
  s.hears('started');
  assert.equal(s.states.at(-1)!.sides.next, true);
  s.dances.list = async () => ({ entries: [{ id: 'mmd_a', failed: {} }] });
  await s.changed();
  assert.deepEqual(s.states.at(-1), await s.get());
  assert.equal(s.states.at(-1)!.sides.next, false);
  s.dances.list = async () => { throw new Error('no library'); };
  await assert.rejects(s.changed());
  assert.equal(s.states.at(-1)!.library, 3);
});

test('a count ends in the queue and the library of then: the dance after the one taken out, or none once a newer start or a stop came', async (t) => {
  const s = counted(t, {});
  await s.begin('mmd_b');
  const undo = await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_b'] });
  assert.equal((await s.get()).coming, 'mmd_c');
  await s.over();
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_c', 'mmd_d']);
  await s.call('dances.stop');

  s.played.length = 0;
  await s.call('dances.change', undo);
  await s.begin('mmd_b');
  s.dances.list = async () => ({ entries: IDS.filter((id) => id !== 'mmd_b').map((id) => ({ id, failed: {} })) });
  await s.changed();
  await s.over();
  assert.deepEqual(s.played, ['mmd_c']);
  await s.call('dances.stop');

  s.played.length = 0;
  await s.begin('mmd_a');
  const read = Promise.withResolvers<Awaited<ReturnType<typeof s.dances.list>>>(), list = s.dances.list;
  s.dances.list = () => read.promise;
  await s.over();
  assert.equal((await s.get()).coming, 'mmd_a');
  await s.call('avatar.stopAction');
  read.resolve(await list());
  await s.turns();
  assert.deepEqual([s.played, (await s.get()).coming], [[], null]);
});

for (const loop of ['off', 'single', 'one', 'shuffle'] as const)
  test(`dances put next during a count follow the one counted in, the latest first, but for one undone: ${loop}`, async (t) => {
    t.mock.method(Math, 'random', () => 0);
    const s = counted(t, { loop });
    await s.begin('mmd_b');
    await s.call('dances.change', { op: 'next', ids: ['mmd_e'] });
    await s.call('dances.change', { op: 'next', ids: ['mmd_d'] });
    const { queue } = await s.get();
    assert.deepEqual(queue, ['mmd_a', 'mmd_b', 'mmd_d', 'mmd_e', 'mmd_c']);
    await s.call('dances.change', await s.call('dances.change', { op: 'next', ids: ['mmd_a'] }));
    assert.deepEqual((await s.get()).queue, queue);
    await s.over();
    s.hears('completed');
    s.hears('completed');
    assert.deepEqual(s.played, ['mmd_b', 'mmd_d', 'mmd_e']);
  });

for (const [loop, follows] of [['single', null], ['one', 'mmd_a'], ['shuffle', 'mmd_b']] as const)
  test(`a dance put next and then undone, or taken out and put back, does not follow; one put next before it still does: ${loop}`, async (t) => {
    t.mock.method(Math, 'random', () => 0);
    for (const undo of ['undo', 'remove']) {
      const s = show({ loop });
      await s.call('dances.play');
      s.hears('started');
      const back = await s.call('dances.change', { op: 'next', ids: ['mmd_d'] });
      if (undo === 'undo') await s.call('dances.change', back);
      else {
        await s.call('dances.change', { op: 'remove', from: 'queue', ids: ['mmd_d'] });
        await s.call('dances.change', { op: 'add', to: 'queue', ids: ['mmd_d'] });
      }
      s.hears('completed');
      assert.deepEqual(s.played, follows === null ? ['mmd_a'] : ['mmd_a', follows], undo);

      const kept = show({ loop });
      await kept.call('dances.play');
      kept.hears('started');
      await kept.call('dances.change', { op: 'next', ids: ['mmd_d'] });
      await kept.call('dances.change', await kept.call('dances.change', { op: 'next', ids: ['mmd_e'] }));
      kept.hears('completed');
      assert.deepEqual(kept.played, ['mmd_a', 'mmd_d']);
    }
  });

test('a pass is one of the part the dance was sent with, whatever the library says since, and never one of a part the user repeats', async () => {
  const s = show({ loop: 'one' }), left = async () => (await s.get()).left;
  s.dances.list = async () => ({ entries: [{ id: 'mmd_a', trim: [3, 8], failed: {} }] });
  await s.call('dances.play');
  s.hears('started');
  await s.call('dances.change', { op: 'left', count: 3 });
  s.dances.list = async () => ({ entries: [{ id: 'mmd_a', failed: {} }] });
  await s.changed();
  for (const t of [7.9, 3.1]) s.progress(t);
  assert.equal(await left(), 2);
  for (const t of [3.2, 7.8, 3.2, 7.8]) s.progress(t, [3.2, 7.8]);
  s.progress(3.2);
  assert.equal(await left(), 2);
  for (const t of [7.9, 3.1]) s.progress(t);
  assert.equal(await left(), 1);
});

test('the play key leaves a dance counted in, made or just sent alone, from the queue or not', async (t) => {
  const s = counted(t, {});
  await s.begin('mmd_b');
  await s.toggle();
  await s.over();
  await s.toggle();
  s.hears('started');
  await s.toggle();
  assert.deepEqual(s.played, ['mmd_b']);
  s.hears('interrupted');
  s.link.livePlays = [{ playId: 'solo', id: 'mmd_e' }];
  await s.toggle();
  assert.equal((await s.get()).coming, null);
  s.link.livePlays = [];
  await s.toggle();
  assert.equal((await s.get()).coming, 'mmd_b');
});

test('a queue in the place of the one that plays comes with its first dance: the one on stage that ends first, or a library that cannot be read, keeps the old one', async () => {
  const s = show({}), list = s.dances.list;
  await s.call('dances.play');
  s.hears('started');
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  s.dances.list = () => pending.promise;
  const other = s.call('dances.play', { ids: ['mmd_d', 'mmd_e'], from: 'favorites', start: 'mmd_e' });
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b']);
  pending.resolve(await list());
  assert.deepEqual(await other, { ok: true });
  assert.deepEqual([s.played.at(-1), (await s.get()).queue], ['mmd_e', ['mmd_d', 'mmd_e']]);
  s.hears('started');
  s.dances.list = async () => { throw new Error('unreadable'); };
  assert.deepEqual(await s.call('dances.play', { ids: ['mmd_a'], from: null }), { ok: false, reason: 'not_started' });
  assert.deepEqual((await s.get()).queue, ['mmd_d', 'mmd_e']);
});

test('a skip or another action while the library loads for a start stays', async () => {
  for (const [op, args, want] of [['dances.skip', [1], ['mmd_a', 'mmd_b']], ['avatar.playChain', ['si', 'chain'], ['mmd_a']],
    // agentd walks her through this one.
    ['avatar.playChain', ['si', 'imported_generated_w'], ['mmd_a']]] as const) {
    const s = show({}), list = s.dances.list;
    await s.call('dances.play');
    s.hears('started');
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
    s.dances.list = () => pending.promise;
    Object.assign(s.link, { linked: async () => {}, hello: { capabilities: ['actions'] }, playChain: () => false });
    s.agentd.json = async () => ({ status: 200, body: { motions: [{ id: 'w', travels: true, action: 'generated_w' }], accepted: true } });
    const start = s.call('dances.play', { start: 'mmd_d' });
    await s.op(op, ...args);
    pending.resolve(await list());
    assert.deepEqual(await start, { ok: false, reason: 'called_off' }, `${op} ${args}`);
    assert.deepEqual(s.played, want, `${op} ${args}`);
  }
});

test('a start reads the library again when a dance was removed while it loaded', async () => {
  const s = show({}), list = s.dances.list, reads: (() => void)[] = [];
  const have = async (ids: string[]) => ({ entries: ids.map((id) => ({ id, failed: {} })) });
  s.dances.list = () => new Promise((done) => { reads.push(() => done(have(IDS))); });
  const start = s.call('dances.play');
  s.dances.list = () => have(['mmd_b']);
  await s.changed();
  reads[0]!();
  assert.deepEqual(await start, { ok: true });
  assert.deepEqual(s.played, ['mmd_b']);
  s.dances.list = list;
});

test('a seek back from the end is no end of a dance, when her progress comes before or with its answer', async () => {
  const s = show({ loop: 'one' });
  await s.call('dances.change', { op: 'left', count: 1 });
  await s.call('dances.play');
  s.hears('started');
  s.progress(9.8);
  const { promise, resolve } = Promise.withResolvers<void>();
  s.link.controlAction = () => promise;
  const sought = s.call('avatar.controlAction', { op: 'seek', at: 0.2 });
  s.progress(0.2);
  s.progress(9.8);
  resolve();
  s.progress(0.2);
  await sought;
  s.progress(0.4);
  assert.deepEqual([s.stops, (await s.get()).now], [[], 'mmd_a']);
  s.progress(9.8);
  s.link.controlAction = async () => { throw new Error('busy'); };
  await s.call('avatar.controlAction', { op: 'seek', at: 5 });
  s.progress(0.1);
  assert.deepEqual(s.stops, ['play-1'], 'after a seek she refused, the end of the pass still counts');
});

test('a limit that could not be saved with the lists counts no dance, and the strip still hears that none is counted in', async () => {
  const s = show({});
  await s.call('dances.play');
  writeFileSync(s.path, '{');
  await s.call('dances.change', { op: 'left', count: 1 });
  assert.equal(s.counted(), null);
  s.hears('completed');
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b']);
});

test('a failed count-in from the wheel or hot key notifies the desktop, while the dance page keeps its own toast', async (t) => {
  const s = counted(t, {});
  assert.deepEqual(await s.call('dances.play', undefined, 'stack'), { ok: true });
  s.dances.list = async () => ({ entries: [] });
  await s.over();
  assert.deepEqual(s.notices, ['没有能播放的舞蹈']);

  s.dances.list = async () => ({ entries: IDS.map((id) => ({ id, failed: {} })) });
  await s.toggle();
  s.dances.list = async () => { throw new Error('no library'); };
  await s.over();
  assert.equal(s.notices.length, 2);
  assert.match(s.notices[1]!, /未响应播放请求/);

  s.dances.list = async () => ({ entries: IDS.map((id) => ({ id, failed: {} })) });
  await s.call('dances.play', undefined, 'main');
  s.dances.list = async () => ({ entries: [] });
  await s.over();
  assert.equal(s.notices.length, 2, 'the dance page reads state.refused itself');
});
