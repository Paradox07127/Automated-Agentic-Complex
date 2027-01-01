// Progress and controls during desktop playback.
import type { PlayControl } from '../../../protocol/ui-bridge/motion.mts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { until } from './wait.ts';

test('her progress of the play reaches the page until its end; pause and seek name the play and end with her answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c3-at-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.connected));
    const play = link.playAction('aster', 'mmd_dance', 1, false, { at: 61.5, paused: true });
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    assert.deepEqual([a.last('play_action')!.at_s, a.last('play_action')!.paused], [61.5, true]);
    const playId = a.last('play_action')!.play_id as string;
    a.send({ type: 'action_played', play_id: playId, id: 'mmd_dance', phase: 'started', reason: null });
    await play;
    a.send({ type: 'action_progress', play_id: playId, t_s: 1.5, duration_s: 184.2, paused: false });
    a.send({ type: 'action_progress', play_id: 'someone-else', t_s: 3, duration_s: 9, paused: false });
    assert.ok(await until(2, () => link.actionProgress !== null));
    assert.deepEqual(link.actionProgress, { playId, id: 'mmd_dance', t: 1.5, duration: 184.2, paused: false, rate: 1, shift: 0, part: null });

    const pause = link.controlAction({ op: 'pause' });
    assert.ok(await until(2, () => a.last('control_action') !== undefined));
    assert.deepEqual({ ...a.last('control_action'), req: 0 }, { v: 1, type: 'control_action', req: 0, play_id: playId, op: 'pause' });
    a.send({ type: 'ack', req: a.last('control_action')!.req, ok: true });
    await pause;
    const seek = link.controlAction({ op: 'seek', at: 90 });
    assert.ok(await until(2, () => a.last('control_action')!.op === 'seek'));
    assert.equal(a.last('control_action')!.at_s, 90);
    a.send({ type: 'ack', req: a.last('control_action')!.req, ok: false, error: 'busy' });
    await assert.rejects(seek, { code: 'busy' });
    for (const [control, sent] of [[{ op: 'rate', rate: 0.75 }, { op: 'rate', rate: 0.75 }], [{ op: 'loop', part: [4, 8.5] }, { op: 'loop', from_s: 4, to_s: 8.5 }],
      [{ op: 'loop', part: null }, { op: 'loop' }], [{ op: 'camera', on: false }, { op: 'camera', on: false }], [{ op: 'shift', by: -0.1 }, { op: 'shift', by_s: -0.1 }]] as const) {
      const before = a.got.length, done = link.controlAction(control.op === 'loop' && control.part ? { op: 'loop', part: [4, 8.5] } : control as PlayControl);
      assert.ok(await until(2, () => a.got.length > before));
      const { v: _v, type: _type, req, play_id: _play, ...rest } = a.last('control_action')!;
      assert.deepEqual(rest, sent);
      a.send({ type: 'ack', req, ok: true });
      await done;
    }

    a.send({ type: 'action_progress', play_id: playId, t_s: 5, duration_s: 184.2, paused: false });
    assert.ok(await until(2, () => link.actionProgress!.t === 5));
    assert.deepEqual([link.actionProgress!.rate, link.actionProgress!.shift], [0.75, -0.1]);

    const asked: string[] = [];
    link.on((e) => { if (e.kind === 'restarting') asked.push(link.actionProgress!.id); });
    link.sendQuit('hidden');
    assert.deepEqual(asked, []);
    link.sendQuit('restart');
    assert.deepEqual(asked, ['mmd_dance'], 'told while what she dances is still known');

    a.send({ type: 'action_played', play_id: playId, id: 'mmd_dance', phase: 'completed', reason: null });
    assert.ok(await until(2, () => link.actionProgress === null));
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dance that is not made yet plays once it is, she goes on until then; a stop or a newer play gives it up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c3-at-')), userPlays: boolean[] = [];
  const bakes: { signal: AbortSignal; made(folder: string): void }[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, onUserPlay: (on) => userPlays.push(on),
    dance: (_character, id, signal) => (id === 'wave' ? null : new Promise((made) => bakes.push({ signal, made }))),
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  const plays = () => a.got.filter((m) => m.type === 'play_action').map((m) => [m.id, m.dance]);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.connected));
    const stopped = link.playAction('aster', 'mmd_1', 1, false);
    assert.ok(await until(2, () => bakes.length === 1));
    assert.deepEqual([userPlays, link.playingAction], [[], 'mmd_1']);
    link.stopAction();
    await assert.rejects(stopped, { code: 'stopped' });
    const replaced = link.playAction('aster', 'mmd_2', 1, false);
    assert.ok(await until(2, () => bakes.length === 2));
    const newer = link.playAction('aster', 'wave', 1, false);
    await assert.rejects(replaced, { code: 'busy' });
    assert.deepEqual(bakes.map((b) => b.signal.aborted), [true, true]);
    for (const b of bakes) b.made('/late');
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    a.send({ type: 'action_played', play_id: a.last('play_action')!.play_id, id: 'wave', phase: 'started', reason: null });
    await newer;
    const waited = link.playAction('aster', 'mmd_3', 1, false);
    assert.ok(await until(2, () => bakes.length === 3));
    assert.equal(link.playingAction, 'wave', 'what she plays stays shown');
    bakes[2]!.made('/cache/mmd_3');
    assert.ok(await until(2, () => a.last('play_action')!.id === 'mmd_3'));
    a.send({ type: 'action_played', play_id: a.last('play_action')!.play_id, id: 'mmd_3', phase: 'started', reason: null });
    await waited;
    assert.deepEqual(plays(), [['wave', undefined], ['mmd_3', '/cache/mmd_3']]);
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
