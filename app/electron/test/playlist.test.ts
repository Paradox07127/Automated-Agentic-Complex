// The setlist over a renderer that starts every dance at once: shuffled rounds, and going on after the show stopped.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MotionPlaylist } from '../../../web/src/bridge/protocol.ts';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { Dances } from '../src/main/dances.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { registry } from '../src/main/ops/index.ts';
import { opsContext } from './ops-context.ts';

const IDS = ['mmd_a', 'mmd_b', 'mmd_c', 'mmd_d', 'mmd_e'];

function show(list: Partial<MotionPlaylist>) {
  const dir = mkdtempSync(join(tmpdir(), 'playlist-'));
  let saves = 0;
  // Each save has a size of its own: Windows can give two in a row one time, and the shell reads the file again only when either changes.
  const save = (l: Partial<MotionPlaylist>) => writeFileSync(join(dir, 'config.json'), JSON.stringify({ motion_playlist: { items: IDS, loop: 'off', speed: 1, ...l } }) + ' '.repeat(saves += 1));
  save(list);
  const played: string[] = [], made: string[] = [];
  let hear: (e: unknown) => void = () => {};
  const link = {
    hello: {}, currentCharacter: 'si', dressed: (c: string) => c, livePlays: [], stopAction: () => {},
    on: (cb: typeof hear) => { hear = cb; return () => {}; },
    playListed: (_: string, id: string) => `play-${played.push(id)}`,
  };
  const ctx = opsContext(dir, { avatar: link as unknown as AvatarHost, dances: { list: async () => ({ entries: IDS.map((id) => ({ id, failed: {} })) }), ahead: (_: string, id: string) => made.push(id) } as unknown as Dances }), page = new PageSession(() => {});
  const surfaces = { main: registry(ctx), stack: registry({ ...ctx, surface: 'stack' }) };
  const call = async (op: string, arg?: unknown, on: 'main' | 'stack' = 'main') => {
    const r = await handle(on, { mainFrame: true, origin: ORIGIN }, { op, args: arg === undefined ? [] : [arg] }, surfaces[on], page);
    return r.ok ? r.value : r.error;
  };
  return {
    played, made, save, call, link,
    /** What her renderer says of the dance playing now. */
    hears: (phase: string) => hear({ kind: 'message', message: { type: 'action_played', play_id: `play-${played.length}`, phase } }),
    lost: () => hear({ kind: 'lost', reason: 'closed' }),
    resume: async () => (await call('avatar.playlistState') as { resume: string | null }).resume,
  };
}

test('shuffle plays every dance once a round, in a new order, no dance twice in a row, each made ready while the one before plays', async () => {
  const s = show({ loop: 'shuffle' });
  await s.call('avatar.playPlaylist');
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
  for (let i = 0; i < 10; i += 1) await s.call('avatar.playPlaylist', { start: 3 });
  assert.deepEqual(s.played, Array(10).fill('mmd_d'));
});

for (const [how, end] of [['another motion', (s) => s.hears('interrupted')], ['a refusal', (s) => s.hears('rejected')], ['her stop', (s) => void s.call('avatar.stopPlaylist')],
  ['a lost renderer', (s) => s.lost()], ['another character', (s) => { s.link.currentCharacter = 'cedar'; }]] as [string, (s: ReturnType<typeof show>) => void][])
  test(`a show ended by ${how} goes on from the dance it stopped at`, async () => {
    const s = show({});
    await s.call('avatar.playPlaylist');
    s.hears('completed');
    assert.equal(await s.resume(), null);
    end(s);
    // The user moved it to another place meanwhile.
    s.save({ items: ['mmd_c', 'mmd_b', 'mmd_a'] });
    assert.deepEqual(await s.call('avatar.playlistState', undefined, 'stack'), { playing: false, index: null, id: null, resume: 'mmd_b' });
    assert.deepEqual(await s.call('avatar.playPlaylist', { resume: true }, 'stack'), { ok: true });
    s.hears('completed');
    assert.deepEqual(s.played, ['mmd_a', 'mmd_b', 'mmd_b', 'mmd_a']);
  });

test('nothing is left to go on with once a show ended by itself or its dance left the list', async () => {
  const s = show({ items: ['mmd_a', 'mmd_b'] });
  await s.call('avatar.playPlaylist');
  s.hears('interrupted');
  s.save({ items: ['mmd_b'] });
  assert.equal(await s.resume(), null);
  assert.deepEqual(await s.call('avatar.playPlaylist', { resume: true }), { ok: false, reason: 'empty' });
  await s.call('avatar.playPlaylist');
  s.hears('completed');
  assert.equal(await s.resume(), null);
});

test('a shuffled show that goes on plays only what its round still lacks', async () => {
  const s = show({ loop: 'shuffle' });
  await s.call('avatar.playPlaylist');
  s.hears('completed');
  s.hears('completed');
  s.hears('interrupted');
  await s.call('avatar.playPlaylist', { resume: true });
  assert.equal(s.played[3], s.played[2]);
  s.hears('completed');
  s.hears('completed');
  assert.deepEqual([...new Set(s.played)].sort(), IDS);
});

test('the strip skips to the dances beside the one that plays, in a shuffled round back to those it has played', async () => {
  const s = show({ loop: 'off' }), skip = (by: number) => s.call('avatar.skipPlaylist', by, 'stack');
  assert.equal(await skip(1), false);
  await s.call('avatar.playPlaylist');
  assert.deepEqual([await skip(-1), await skip(1), await skip(1), await skip(-1)], [false, true, true, true]);
  assert.deepEqual(s.played, ['mmd_a', 'mmd_b', 'mmd_c', 'mmd_b']);
  s.hears('completed');
  assert.equal(s.played.at(-1), 'mmd_c', 'it goes on from there');

  s.save({ loop: 'all' });
  await s.call('avatar.playPlaylist');
  assert.equal(await skip(-1), true);
  assert.equal(s.played.at(-1), 'mmd_e');

  s.save({ loop: 'shuffle' });
  s.played.length = 0;
  await s.call('avatar.playPlaylist');
  assert.equal(await skip(-1), false);
  for (let i = 1; i < IDS.length; i += 1) await skip(1);
  assert.deepEqual([...s.played].sort(), IDS);
  await skip(-1);
  assert.equal(s.played.at(-1), s.played.at(-3));
});
