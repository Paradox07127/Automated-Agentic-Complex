// Her weapon in the desktop's poses over a real HostLink and a fake avatar on its socket.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AvatarPoses, desktopPoses, photoPoses } from '../src/main/camera/pose.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { until } from './wait.ts';

const row = (id: string, pose: string) => ({ id, name: id, section: 'idle', duration: null, trigger: '', required_reason: null, missing: null, pose });

test('she is offered to draw her weapon and, holding it, to put it away; hiding it puts it away and takes the item off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pose-')), logs: string[] = [];
  let poses: AvatarPoses | null = null;
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => logs.push(l), onPoseState: (s) => poses?.state(s) });
  poses = new AvatarPoses({ link, log: (l) => logs.push(l) });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link, { replies: true });
  const weapon = () => desktopPoses(poses!)!.slots.filter((s) => s.title.includes('武器'));
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions', 'poses'],
      layers: [{ id: 'weapon', name: '武器' }], hidden_layers: [] });
    assert.ok(await until(2, () => link.connected && a.got.length > 0));
    a.send({ type: 'actions', character: 'aster', switches: {}, actions: [row('stand', 'stand'), row('chair', 'sit'), row('ground', 'floor'), row('draw', 'weapon')] });
    assert.ok(await until(2, () => poses!.weapon() !== undefined));
    assert.deepEqual(weapon(), [{ title: '拿出武器', id: 'draw', reason: null }]);
    assert.deepEqual([false, true].map((bust) => photoPoses(poses!, bust).map((p) => p.id)), [['stand', 'chair', 'ground', 'draw'], ['stand', 'draw']], 'she sits in no bust picture');

    await poses.set('draw');
    a.send({ type: 'pose_state', character: 'aster', id: 'draw', locked: false });
    assert.ok(await until(2, () => poses!.current === 'draw'));
    assert.deepEqual(weapon(), [{ title: '收起武器', id: null, reason: null }]);

    a.send({ type: 'layers_changed', req: 1, hidden: ['weapon'] });
    assert.ok(await until(2, () => a.last('set_pose')?.id === null), logs.join('\n'));
    assert.deepEqual(weapon(), []);

    a.send({ type: 'pose_state', character: 'aster', id: 'stand', locked: false });
    assert.ok(await until(2, () => poses!.current === 'stand'));
    a.close();
    assert.ok(await until(2, () => !link.connected));
    assert.equal(poses.current, null, 'the next renderer starts automatic');
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
