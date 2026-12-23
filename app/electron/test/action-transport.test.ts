// Progress and controls during desktop playback.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { until } from './wait.ts';

test('her progress of the play reaches the page until its end; pause and seek name the play and end with her answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c3-at-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, offers: [...MOTION_OFFERS] });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', 'actions', 'action_loop', 'action_transport'] });
    assert.ok(await until(2, () => link.connected));
    const play = link.playAction('aster', 'mmd_dance', 1, false);
    assert.ok(await until(2, () => a.last('play_action') !== undefined));
    const playId = a.last('play_action')!.play_id as string;
    a.send({ type: 'action_played', play_id: playId, id: 'mmd_dance', phase: 'started', reason: null });
    await play;
    a.send({ type: 'action_progress', play_id: playId, t_s: 1.5, duration_s: 184.2, paused: false });
    a.send({ type: 'action_progress', play_id: 'someone-else', t_s: 3, duration_s: 9, paused: false });
    assert.ok(await until(2, () => link.actionProgress !== null));
    assert.deepEqual(link.actionProgress, { playId, id: 'mmd_dance', t: 1.5, duration: 184.2, paused: false });

    const pause = link.controlAction('pause');
    assert.ok(await until(2, () => a.last('control_action') !== undefined));
    assert.deepEqual({ ...a.last('control_action'), req: 0 }, { v: 1, type: 'control_action', req: 0, play_id: playId, op: 'pause' });
    a.send({ type: 'ack', req: a.last('control_action')!.req, ok: true });
    await pause;
    const seek = link.controlAction('seek', 90);
    assert.ok(await until(2, () => a.last('control_action')!.op === 'seek'));
    assert.equal(a.last('control_action')!.at_s, 90);
    a.send({ type: 'ack', req: a.last('control_action')!.req, ok: false, error: 'busy' });
    await assert.rejects(seek, { code: 'busy' });

    a.send({ type: 'action_played', play_id: playId, id: 'mmd_dance', phase: 'completed', reason: null });
    assert.ok(await until(2, () => link.actionProgress === null));
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
