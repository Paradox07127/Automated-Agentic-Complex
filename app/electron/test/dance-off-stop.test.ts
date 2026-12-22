// Turning 舞蹈 off in a settings save, from whichever page, stops a dance the desktop plays over the host link: the setlist
// and a dance the user played; other motions keep playing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { C3Message } from '../src/common/c3.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

const row = (id: string) => ({ id, name: id, section: 'idle', duration: 10, trigger: '', required_reason: null, missing: null });

type Call = (op: string, ...args: unknown[]) => Promise<unknown>;

/** A renderer that lists `actions` and `action_loop` but not `action_transport`, so no progress sample ever comes. `call` is
 *  the main window's ops, `ring` the desktop's: each its own context over the one link, as index.ts makes them. */
async function desk(run: (o: { a: FakeAvatar; link: HostLink; userPlays: boolean[]; call: Call; ring: Call; now: { a: FakeAvatar } }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'dance-off-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ plugins: { dance: true },
    motion_playlist: { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 } }));
  const userPlays: boolean[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: false }), onUserPlay: (playing) => userPlays.push(playing), log: () => {} });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  /** The renderer the link talks to; a restart replaces it. */
  const now = { a };
  a.onReceive = (m: C3Message) => {
    if (m.type === 'get_actions') a.send({ type: 'actions', character: 'aster', switches: {}, actions: [row('mmd_a'), row('mmd_b'), row('wave')] });
    if (m.type === 'play_action') a.send({ type: 'action_played', play_id: m.play_id, id: m.id, phase: 'started', reason: null });
  };
  const ctx: OpsContext = {
    platform: 'mac', feedSource: null, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, supervisor: null, library: null, avatar: linkAvatarHost(link, () => true), confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  };
  const ops = registry(ctx), ringOps = registry({ ...ctx, surface: 'stack', avatar: linkAvatarHost(link, () => true) });
  const page = new PageSession(() => {});
  const ring: Call = async (op, ...args) => {
    const reply = await handle('stack', { mainFrame: true, origin: ORIGIN }, { op, args }, ringOps, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  const call = async (op: string, ...args: unknown[]) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    if (op === 'settings.save') {
      // A later message on the same stream reaches the avatar after any stop sent by the save.
      const first = now.a.got.length;
      assert.ok(link.send({ v: 1, type: 'get_actions' }));
      assert.ok(await until(2, () => now.a.got.slice(first).some(m => m.type === 'get_actions')));
    }
    return reply.ok ? reply.value : { error: reply.error };
  };
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['actions', 'action_loop'] });
    assert.ok(await until(2, () => link.hello?.pid === 99 && link.currentCharacter === 'aster'));
    await run({ a, link, userPlays, call, ring, now });
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A save reply without an error and with nothing left unapplied. */
const saved = (r: unknown) => {
  const reply = r as { error?: unknown; notApplied?: unknown[] };
  return reply.error === undefined && reply.notApplied?.length === 0;
};
const stops = (a: FakeAvatar) => a.got.filter((m) => m.type === 'stop_action').map((m) => m.play_id);

test('turning 舞蹈 off stops a dance the user played before any progress of it came', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playAction', 'mmd_a', 1, { loop: true }), null);
    const playId = a.last('play_action')!.play_id;
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.deepEqual(stops(a), [playId]);
  });
});

test('turning 舞蹈 off leaves a motion that is not a dance playing', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playAction', 'wave', 1, { loop: true }), null);
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.deepEqual(stops(a), []);
  });
});

test('the setlist keeps playing through a save until 舞蹈 turns off', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const playId = a.last('play_action')!.play_id;
    assert.equal(saved(await call('settings.save', { 'plugins.dance': true, mute: true })), true);
    assert.deepEqual(stops(a), []);
    assert.deepEqual(await call('avatar.playlistState'), { playing: true, index: 0, id: 'mmd_a' });
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.deepEqual(stops(a), [playId]);
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
  });
});

test('a setlist started from the desktop shows on the main window, and 舞蹈 off there stops it', async () => {
  await desk(async ({ a, link, call, ring }) => {
    assert.deepEqual(await ring('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const playId = a.last('play_action')!.play_id;
    assert.deepEqual(await call('avatar.playlistState'), { playing: true, index: 0, id: 'mmd_a' });
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.deepEqual(stops(a), [playId]);
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
    // The desktop's list does not go on to the next item.
    a.send({ type: 'action_played', play_id: playId, id: 'mmd_a', phase: 'completed', reason: null });
    assert.ok(await until(2, () => link.playingAction === null));
    await sleep(100);
    assert.equal(a.last('play_action')!.id, 'mmd_a');
  });
});

/** Answers each `play_action` with `busy` while `busy()` holds, else `started`. */
function busyWhile(a: FakeAvatar, busy: () => boolean) {
  const base = a.onReceive!;
  a.onReceive = (m) => {
    if (m.type !== 'play_action' || !busy()) return base(m);
    a.send({ type: 'action_played', play_id: m.play_id, id: m.id, phase: 'rejected', reason: 'busy' });
  };
}
const playIds = (a: FakeAvatar) => a.got.filter((m) => m.type === 'play_action').map((m) => m.play_id);

test('a setlist play goes through the link: agentd stands down, a busy answer is asked again with the same id, the link tracks it', async () => {
  await desk(async ({ a, link, userPlays, call }) => {
    let answers = 0;
    busyWhile(a, () => answers++ === 0);
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => playIds(a).length === 2));
    const [first, again] = playIds(a);
    assert.equal(again, first);
    assert.deepEqual(userPlays, [true]);
    assert.equal(link.playingAction, 'mmd_a');
    assert.deepEqual(await call('avatar.playlistState'), { playing: true, index: 0, id: 'mmd_a' });
    a.send({ type: 'action_played', play_id: first, id: 'mmd_a', phase: 'completed', reason: null });
    assert.ok(await until(2, () => a.last('play_action')?.id === 'mmd_b'));
    assert.equal(userPlays.at(-1), true);
    a.send({ type: 'action_played', play_id: a.last('play_action')!.play_id, id: 'mmd_b', phase: 'completed', reason: null });
    assert.ok(await until(2, () => link.playingAction === null && userPlays.at(-1) === false));
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
  });
});

test('舞蹈 off while a setlist play waits out a busy answer gives it up', async () => {
  await desk(async ({ a, link, userPlays, call }) => {
    busyWhile(a, () => true);
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => playIds(a).length === 2));
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    const sent = playIds(a).length;
    assert.deepEqual(stops(a), []);
    assert.equal(link.playingAction, null);
    assert.equal(userPlays.at(-1), false);
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
    await sleep(600);
    assert.equal(playIds(a).length, sent);
  });
});

/** Answers each `play_action` with `busy`, but holds the answer to the `held`th one until the test sends it. */
function busyHolding(a: FakeAvatar, held: number) {
  const base = a.onReceive!;
  const out: { answer: (() => void) | null } = { answer: null };
  let n = 0;
  a.onReceive = (m) => {
    if (m.type !== 'play_action') return base(m);
    const answer = () => a.send({ type: 'action_played', play_id: m.play_id, id: m.id, phase: 'rejected', reason: 'busy' });
    if (++n === held) out.answer = answer; else answer();
  };
  return out;
}

test('舞蹈 off while a setlist play is sent again after busy and not yet answered gives it up; its late busy sends nothing more', async () => {
  await desk(async ({ a, link, userPlays, call }) => {
    const second = busyHolding(a, 2);
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => second.answer !== null));
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.equal(link.playingAction, null);
    assert.equal(userPlays.at(-1), false);
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
    const sent = playIds(a).length;
    second.answer!();
    await sleep(600);
    assert.equal(playIds(a).length, sent);
    assert.deepEqual(stops(a), []);
  });
});

test('舞蹈 off while a setlist play is sent again after busy: a started answer to it is stopped', async () => {
  await desk(async ({ a, link, call }) => {
    const second = busyHolding(a, 2);
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => second.answer !== null));
    const playId = a.last('play_action')!.play_id;
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    a.send({ type: 'action_played', play_id: playId, id: 'mmd_a', phase: 'started', reason: null });
    assert.ok(await until(2, () => stops(a).length > 0));
    assert.deepEqual(stops(a), [playId]);
    assert.equal(link.playingAction, null);
  });
});

test('舞蹈 off while a dance the user played is sent again after busy and not yet answered gives it up', async () => {
  await desk(async ({ a, link, userPlays, call }) => {
    const second = busyHolding(a, 2);
    const played = call('avatar.playAction', 'mmd_a', 1, { loop: true });
    assert.ok(await until(2, () => second.answer !== null));
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    const sent = playIds(a).length;
    second.answer!();
    await sleep(600);
    assert.equal(playIds(a).length, sent);
    assert.equal(link.playingAction, null);
    assert.equal(userPlays.at(-1), false);
    assert.notEqual((await played as { error?: unknown }).error, undefined);
  });
});

test('舞蹈 off while the setlist plays and another dance the user picked is not answered yet stops both', async () => {
  await desk(async ({ a, link, call }) => {
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const listed = a.last('play_action')!.play_id;
    const base = a.onReceive!;
    let held: C3Message | null = null;
    a.onReceive = (m) => { if (m.type === 'play_action') held = m; else base(m); };
    const played = call('avatar.playAction', 'mmd_b', 1, { loop: true });
    assert.ok(await until(2, () => held !== null));
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.deepEqual(stops(a), [listed]);
    assert.notEqual((await played as { error?: unknown }).error, undefined);
    // Given up before any answer: a start of it is stopped.
    const dance = held!.play_id;
    a.send({ type: 'action_played', play_id: dance, id: 'mmd_b', phase: 'started', reason: null });
    assert.ok(await until(2, () => stops(a).length === 2));
    assert.deepEqual(stops(a), [listed, dance]);
    a.send({ type: 'action_played', play_id: listed, id: 'mmd_a', phase: 'interrupted', reason: 'stopped' });
    a.send({ type: 'action_played', play_id: dance, id: 'mmd_b', phase: 'interrupted', reason: 'stopped' });
    assert.ok(await until(2, () => link.playingAction === null));
  });
});

/** Closes the renderer and dials one of the same character that answers nothing by itself. */
async function restart(now: { a: FakeAvatar }, link: HostLink): Promise<FakeAvatar> {
  now.a.close();
  assert.ok(await until(2, () => link.hello === null));
  const b = new FakeAvatar(link);
  b.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['actions', 'action_loop'] });
  assert.ok(await until(2, () => link.hello !== null && link.currentCharacter === 'aster'));
  now.a = b;
  return b;
}

test('a renderer restart during a setlist the desktop started ends it', async () => {
  await desk(async ({ a, link, call, ring, now }) => {
    assert.deepEqual(await ring('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const b = await restart(now, link);
    try {
      assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
      assert.equal(link.playingAction, null);
    } finally {
      b.close();
    }
  });
});

for (const [what, stop] of [['the setlist is stopped', (call: Call) => call('avatar.stopPlaylist')],
  ['舞蹈 turns off', (call: Call) => call('settings.save', { 'plugins.dance': false })]] as const) {
  test(`a setlist start still loading her list after a restart does not start once ${what}`, async () => {
    await desk(async ({ link, call, now }) => {
      const b = await restart(now, link);
      try {
        const started = call('avatar.playPlaylist');
        assert.ok(await until(2, () => b.last('get_actions') !== undefined));
        await stop(call);
        b.send({ type: 'actions', character: 'aster', switches: {}, actions: [row('mmd_a'), row('mmd_b'), row('wave')] });
        assert.deepEqual(await started, { ok: false, reason: 'not_started' });
        await sleep(100);
        assert.equal(b.last('play_action'), undefined);
      } finally {
        b.close();
      }
    });
  });
}
