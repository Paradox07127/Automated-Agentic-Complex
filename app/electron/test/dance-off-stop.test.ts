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
import { until } from './wait.ts';

const row = (id: string) => ({ id, name: id, section: 'idle', duration: 10, trigger: '', required_reason: null, missing: null });

/** A renderer that lists `actions` and `action_loop` but not `action_transport`, so no progress sample ever comes. */
async function desk(run: (o: { a: FakeAvatar; call(op: string, ...args: unknown[]): Promise<unknown> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'dance-off-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ plugins: { dance: true },
    motion_playlist: { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 } }));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: false }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  a.onReceive = (m: C3Message) => {
    if (m.type === 'get_actions') a.send({ type: 'actions', character: 'aster', switches: {}, actions: [row('mmd_a'), row('mmd_b'), row('wave')] });
    if (m.type === 'play_action') a.send({ type: 'action_played', play_id: m.play_id, id: m.id, phase: 'started', reason: null });
  };
  const ctx: OpsContext = {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, supervisor: null, library: null, avatar: linkAvatarHost(link, () => true), confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  };
  const ops = registry(ctx), page = new PageSession(() => {});
  const call = async (op: string, ...args: unknown[]) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['actions', 'action_loop'] });
    assert.ok(await until(2, () => link.hello?.pid === 99 && link.currentCharacter === 'aster'));
    await run({ a, call });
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
    assert.ok(await until(2, () => stops(a).length > 0), a.types().join(','));
    assert.deepEqual(stops(a), [playId]);
  });
});

test('turning 舞蹈 off leaves a motion that is not a dance playing', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playAction', 'wave', 1, { loop: true }), null);
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(stops(a), []);
  });
});

test('turning 舞蹈 off stops the setlist: its own play is stopped and no next item follows', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const playId = a.last('play_action')!.play_id;
    assert.deepEqual(await call('avatar.playlistState'), { playing: true, index: 0, id: 'mmd_a' });
    assert.equal(saved(await call('settings.save', { 'plugins.dance': false })), true);
    assert.ok(await until(2, () => stops(a).length > 0), a.types().join(','));
    assert.deepEqual(stops(a), [playId]);
    assert.deepEqual(await call('avatar.playlistState'), { playing: false, index: null, id: null });
  });
});

test('a save that leaves 舞蹈 on stops nothing', async () => {
  await desk(async ({ a, call }) => {
    assert.deepEqual(await call('avatar.playPlaylist'), { ok: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    assert.equal(saved(await call('settings.save', { 'plugins.dance': true, mute: true })), true);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(stops(a), []);
    assert.deepEqual(await call('avatar.playlistState'), { playing: true, index: 0, id: 'mmd_a' });
  });
});
