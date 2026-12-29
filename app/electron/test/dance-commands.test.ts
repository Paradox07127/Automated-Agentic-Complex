import assert from 'node:assert/strict';
import { test } from 'node:test';
import { danceCommands } from '../src/main/commands/dance.ts';
import { until } from './wait.ts';

type Options = Parameters<typeof danceCommands>[0];
type LinkEvent = Parameters<Parameters<Options['link']['on']>[0]>[0];

function commands(folder: Options['folder'] = () => 'made', told: (body: Record<string, unknown>) => Promise<void> = async () => {}) {
  const posted: [string, Record<string, unknown>][] = [], stopped: (string | undefined)[] = [], heard: ((e: LinkEvent) => void)[] = [];
  const link = { currentCharacter: 'aster', livePlays: [] as { playId: string; id: string }[], plays: 0,
    playListed: () => `play-${++link.plays}`, stopAction: (id?: string) => { stopped.push(id); }, on: (h: (e: LinkEvent) => void) => { heard.push(h); return () => {}; } };
  const dance = danceCommands({ link, folder, log: () => {}, post: async (path, body) => { await told(body as Record<string, unknown>); posted.push([path, body as Record<string, unknown>]); return { status: 200 }; } });
  const ask = async (op: string, character = 'aster', dance_id = 'd'): Promise<unknown> => {
    const before = posted.length;
    dance.received({ event: 'dance', id: '1', data: JSON.stringify({ request_id: 'r', op, dance_id, id: 'mmd_waltz', character }) });
    assert.ok(await until(2, () => posted.length > before));
    const [path, { ok, reason }] = posted.at(-1)!;
    return [path, ok, reason];
  };
  const played = (phase: string, play_id = 'play-1') => heard.forEach((h) => h({ kind: 'message', message: { v: 1, type: 'action_played', play_id, id: 'mmd_waltz', phase, reason: null } } as LinkEvent));
  return { link, dance, ask, played, posted, stopped, lost: () => heard.forEach((h) => h({ kind: 'lost' } as LinkEvent)) };
}

test('a dance a program asks for never takes the place of a play of the user, nor goes to another character', async () => {
  const c = commands();
  c.link.livePlays = [{ playId: 'the-user-s', id: 'wave' }];
  assert.deepEqual(await c.ask('play'), ['/shell/receipts', false, 'user_play']);
  c.link.livePlays = [];
  assert.deepEqual(await c.ask('play', 'birch'), ['/shell/receipts', false, 'character_changed']);
  assert.equal(c.link.plays, 0);
});

test('its phases are told as the program\'s, a lost link ends it, and a play of the user is not told', async () => {
  const c = commands();
  assert.deepEqual(await c.ask('play'), ['/shell/receipts', true, undefined]);
  assert.deepEqual([c.dance.owns('play-1'), c.dance.owns('the-user-s')], [true, false]);
  c.played('started');
  c.played('started', 'the-user-s');
  c.lost();
  c.lost();
  assert.ok(await until(2, () => c.posted.length === 3));
  assert.deepEqual(c.posted.slice(1), [
    ['/behavior/action_played', { id: 'mmd_waltz', phase: 'started', program: 'd' }],
    ['/behavior/action_played', { id: 'mmd_waltz', phase: 'interrupted', program: 'd', reason: 'connection_lost' }]]);
});

test('its end is told after its start, however long that takes', async () => {
  const slow = Promise.withResolvers<void>();
  const c = commands(undefined, (body) => (body.phase === 'started' ? slow.promise : Promise.resolve()));
  await c.ask('play');
  c.played('started');
  c.lost();
  await new Promise((resolve) => setImmediate(resolve));
  slow.resolve();
  assert.ok(await until(2, () => c.posted.length === 3));
  assert.deepEqual(c.posted.slice(1).map(([, b]) => b.phase), ['started', 'interrupted']);
});

test('a stop ends the wait for a dance that someone else has made too', async () => {
  const c = commands(() => new Promise(() => {}));
  c.dance.received({ event: 'dance', id: '1', data: JSON.stringify({ request_id: 'make', op: 'make', dance_id: 'd', id: 'mmd_waltz', character: 'aster' }) });
  await c.ask('stop');
  assert.ok(await until(2, () => c.posted.some(([, b]) => b.request_id === 'make' && b.reason === 'stopped')));
});

test('a stop ends the dance while it is made, before it plays and while it plays', async () => {
  let made = '';
  const c = commands((_character, _id, signal) => new Promise((_, reject) => { made = 'begun'; signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
  c.dance.received({ event: 'dance', id: '1', data: JSON.stringify({ request_id: 'make', op: 'make', dance_id: 'd', id: 'mmd_waltz', character: 'aster' }) });
  assert.equal(made, 'begun');
  await c.ask('stop');
  assert.ok(await until(2, () => c.posted.some(([, b]) => b.request_id === 'make' && b.ok === false)));
  assert.deepEqual(await c.ask('play'), ['/shell/receipts', false, 'stopped']);
  const playing = commands();
  await playing.ask('play');
  await playing.ask('stop');
  assert.deepEqual(playing.stopped, ['play-1']);
});

test('a stop from an agentd that started again names no dance and ends the one she dances', async () => {
  const c = commands();
  assert.deepEqual(await c.ask('stop', 'aster', ''), ['/shell/receipts', false, 'not_dancing']);
  await c.ask('play');
  assert.deepEqual(await c.ask('stop', 'aster', ''), ['/shell/receipts', true, undefined]);
  assert.deepEqual(c.stopped, ['play-1']);
});
