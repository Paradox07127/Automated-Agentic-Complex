// src/main/camera/shell.ts as index.ts wires it, over a real HostLink and a fake avatar on its socket: `camera_gesture`
// saves the camera to a temporary config.json, her list ignores a stored pose lock, `pose_state` reaches the poses, and
// a pat, a pinch or a line of her own asks for the close-up.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type ShellCamera, shellCamera } from '../src/main/camera/shell.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

/** Her at half her size and 40 points up on a visible frame 900 points high; what she is told goes to `placed`. */
const standingAt = (placed: string[]) => () => ({
  resizeStart: () => ({ frame: { x: 700, y: 40, w: 60, h: 100 }, scale: 0.5, visible: { x: 0, y: 0, w: 1440, h: 900 }, screen: { x: 0, y: 0, w: 1440, h: 1000 }, ground: 40, height: 900 }),
  resizePreview: (scale: number, ground: number) => { placed.push(`${scale.toFixed(3)} ${ground}`); },
  followResize: () => {},
  resizeCommit: (scale: number, ground: number) => { placed.push(`commit ${scale} ${ground}`); },
});

test('shellCamera over HostLink: gesture saved and sent, poses are temporary, pose_state kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cam-')), configPath = join(dir, 'config.json'), logs: string[] = [], restarts: string[] = [];
    writeFileSync(configPath, JSON.stringify({ render_camera_yaw: 0, render_camera_pitch: 0, pose_lock: { aster: 'pose_sit' } }));
    let writable = false;
    const notices: string[] = [];
    let camera: ShellCamera | null = null;
    const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
      fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => logs.push(l),
      onPoseState: (s) => camera?.poses.state(s), onCameraGesture: (g) => camera?.camera.gesture(g) });
    camera = shellCamera({ link, configPath,
      save: (values) => {
        if (!writable) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        saveSettings(configPath, values);
      }, notice: (text) => notices.push(text),
      restartAvatar: () => restarts.push('restart'), figure: () => link.avatarFrame, standing: standingAt([]), overlay: null, log: (l) => logs.push(l) });
    await link.start();
    link.rendererStarted();
    const a = new FakeAvatar(link, { replies: true });
    try {
      a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster',
        capabilities: ['actions', 'poses'] });
      // The link counts as connected at her hello; its own hello reaches her a moment later.
      assert.ok(await until(2, () => link.connected && a.got.length > 0));

      const turns = () => a.got.filter((m) => m.type === 'set_render');
      const drag = async () => {
        const start = turns().length;
        a.send({ type: 'camera_gesture', phase: 'began', dx: 0, dy: 0, zoom: 1, size: 1, rise: 0 });
        a.send({ type: 'camera_gesture', phase: 'changed', dx: 10, dy: 0, zoom: 1.5, size: 1, rise: 0 });
        assert.ok(await until(2, () => turns().length > start), `${a.types()}`);
        a.send({ type: 'camera_gesture', phase: 'ended', dx: 0, dy: 0, zoom: 1, size: 1, rise: 0 });
        assert.ok(await until(2, () => turns().length >= start + 2), `${a.types()}`);
        return turns().slice(start);
      };
      const failed = await drag();
      assert.ok(notices[0]);
      assert.equal((failed[1]!.camera as { yaw: number }).yaw, 0, 'the live drag was rolled back');
      writable = true;
      const renders = await drag();
      assert.deepEqual(renders[0]!.camera, { yaw: 4, pitch: 0, zoom: 1.5, live: true });
      assert.equal(typeof renders[1]!.req, 'number');
      assert.deepEqual(renders[1]!.camera, { yaw: 4, pitch: 0, zoom: 1.5, sway: false, track: 'stage', framing: 'full',
        head: 0.62, size: 1, rise: 0, cover: false, edge: 'auto', window: false, scene: 'page', depth: 1, turn: 1, body: true, reach: true, hand: 1.2 });
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.deepEqual([saved.render_camera_yaw, saved.render_camera_pitch, saved.render_camera_zoom], [4, 0, 1.5]);

      a.send({ type: 'actions', character: 'aster', switches: {}, actions: [{ id: 'pose_sit', name: '坐', section: 'idle', duration: null,
        trigger: '', required_reason: null, missing: null, pose: 'sit' }] });
      assert.ok(await until(2, () => camera!.poses.slots.length > 0));
      assert.equal(a.last('set_pose'), undefined);
      await camera.poses.set('pose_sit');
      assert.deepEqual({ ...a.last('set_pose'), req: 0 }, { v: 1, type: 'set_pose', character: 'aster', id: 'pose_sit', lock: false, req: 0 });
      a.send({ type: 'pose_state', character: 'aster', id: 'pose_sit', locked: false });
      assert.ok(await until(2, () => camera!.poses.current === 'pose_sit'));
      assert.deepEqual(restarts, []);
    } finally {
      camera.stop();
      a.close();
      link.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

/** The camera, the link and the reports as index.ts wires them, a fake avatar, and an agentd that has the speeches in `own` as one line of hers. */
async function closeupRig(saved: Record<string, unknown>, own: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'closeup-')), configPath = join(dir, 'config.json');
  const save = (values: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify(values));
  save(saved);
  const placed: string[] = [];
  let camera: ShellCamera | null = null;
  const reports = rendererReports({
    agentd: { request: async (_method, _path, json) => {
      const { speech_id, state } = json as { speech_id: string; state: string };
      return { status: 200, body: Buffer.from(JSON.stringify({ applied: true, why: null, own: own.includes(speech_id) && !(state === 'ended' && speech_id === own.at(-1)) })) };
    } },
    agentdRunning: () => false, withBodyState: (put) => put(null), settings: () => ({}), weaponHidden: () => false, log: () => {},
    dressed: (c) => c, motionEdits: () => {}, ownLine: (goesOn) => camera!.ownLine(goesOn) });
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }),
    onCameraGesture: (g) => camera!.camera.gesture(g), log: () => {}, ...reports.options });
  link.on(reports.linkEvent);
  const disk = { full: false };
  camera = shellCamera({ link, configPath, save: (v) => {
    if (disk.full) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    saveSettings(configPath, v);
  }, notice: () => {},
    restartAvatar: () => {}, figure: () => link.avatarFrame, standing: standingAt(placed), overlay: null, log: () => {} });
  await link.start();
  link.rendererStarted();
  const avatars: FakeAvatar[] = [];
  const connect = async () => {
    const a = new FakeAvatar(link, { replies: true });
    avatars.push(a);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.connected && a.got.length > 0));
    return a;
  };
  return {
    camera, link, save, connect, configPath, placed, disk,
    /** Each `closeup` this avatar was sent. */
    asked: (a: FakeAvatar) => a.got.flatMap((m) => (m.type === 'set_render' && (m.camera as { closeup?: boolean }).closeup !== undefined ? [(m.camera as { closeup: boolean }).closeup] : [])),
    touch: (a: FakeAvatar, trigger: 'pat' | 'pinch', phase: 'began' | 'ended') => a.send({ type: 'reaction', trigger, phase }),
    clause: (a: FakeAvatar, speech_id: string, state: 'started' | 'ended') => a.send({ type: 'playback', speech_id, clause_id: 'c', state, sample: 0, rate: 48000 }),
    close: () => {
      camera.stop();
      for (const a of avatars) a.close();
      link.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a lost gesture restores the latest saved camera on reconnect and its stray end cannot overwrite the next edit', async () => {
  const rig = await closeupRig({ render_camera_yaw: 18 });
  try {
    const first = await rig.connect();
    const gesture = (a: FakeAvatar, phase: string, dx = 0) => a.send({ type: 'camera_gesture', phase, dx, dy: 0, zoom: 1, size: 1, rise: 0 });
    const view = (a: FakeAvatar) => a.last('set_render')?.camera as { yaw: number; live?: boolean } | undefined;
    gesture(first, 'began');
    gesture(first, 'changed', 5);
    assert.ok(await until(2, () => view(first)?.yaw === 20));
    first.close();
    assert.ok(await until(2, () => !rig.link.connected));
    rig.save({ render_camera_yaw: 9, bust_camera_yaw: 11 });
    const next = await rig.connect();
    assert.ok(await until(2, () => view(next)?.yaw === 9));
    gesture(next, 'ended', 5);
    gesture(next, 'began');
    gesture(next, 'changed', 10);
    assert.ok(await until(2, () => view(next)?.yaw === 13));
    saveSettings(rig.configPath, { framing: 'bust', render_camera_pitch: 7 });
    gesture(next, 'ended');
    assert.ok(await until(2, () => view(next)?.yaw === 11 && !view(next)?.live));
    const saved = JSON.parse(readFileSync(rig.configPath, 'utf8'));
    assert.deepEqual([saved.render_camera_yaw, saved.render_camera_pitch, saved.bust_camera_yaw], [13, 7, 11]);
  } finally {
    rig.close();
  }
});

test('the wheel changes her size and a Shift drag her height, saved at the end; her upper body changes its own', async () => {
  const rig = await closeupRig({ bust_size: 0.8 });
  try {
    const a = await rig.connect();
    const gesture = (phase: string, more = {}) => a.send({ type: 'camera_gesture', phase, dx: 0, dy: 0, zoom: 1, size: 1, rise: 0, ...more });
    const both = () => {
      gesture('began');
      gesture('changed', { size: 1.5 });
      gesture('changed', { rise: 90.4 });
      gesture('ended');
    };
    both();
    assert.ok(await until(2, () => rig.placed.some((l) => l.startsWith('commit'))), `${rig.placed}`);
    assert.deepEqual(rig.placed, ['0.750 40', '0.750 130.4', '0.750 130', 'commit 0.75 130']);
    // Turning the camera leaves both alone.
    gesture('began');
    gesture('changed', { dx: 5 });
    gesture('ended');
    const saved = () => JSON.parse(readFileSync(rig.configPath, 'utf8'));
    assert.ok(await until(2, () => saved().render_camera_yaw === 2));
    assert.equal(rig.placed.length, 4);
    // A camera that is not written takes her size back too.
    rig.disk.full = true;
    gesture('began');
    gesture('changed', { size: 1.5, dx: 5 });
    gesture('ended');
    assert.ok(await until(2, () => rig.placed.length === 6));
    assert.deepEqual(rig.placed.splice(4), ['0.750 40', '0.500 40']);
    rig.disk.full = false;
    rig.save({ framing: 'bust', bust_size: 0.8 });
    both();
    assert.ok(await until(2, () => saved().bust_rise > 0), JSON.stringify(saved()));
    assert.deepEqual([saved().bust_size.toFixed(3), saved().bust_rise.toFixed(3), rig.placed.length], ['1.200', '0.100', 4]);
    // Over the taskbar her box may go up all of the screen.
    rig.save({ framing: 'bust', bust_cover_taskbar: true });
    both();
    assert.ok(await until(2, () => saved().bust_rise > 0), JSON.stringify(saved()));
    assert.equal(saved().bust_rise.toFixed(3), '0.090');
  } finally {
    rig.close();
  }
});

test('a pat and a pinch during it bring her near at once and once, and she goes back 1.5 s after the last of them ends', async () => {
  const rig = await closeupRig({ render_camera_auto_closeup: 'events' });
  try {
    const a = await rig.connect();
    rig.touch(a, 'pat', 'began');
    assert.ok(await until(0.5, () => rig.asked(a).length === 1), 'at once');
    rig.touch(a, 'pinch', 'began');
    rig.touch(a, 'pat', 'ended');
    await sleep(1800);
    assert.deepEqual(rig.asked(a), [true], 'the pinch still holds her near');
    rig.touch(a, 'pinch', 'ended');
    await sleep(1200);
    assert.deepEqual(rig.asked(a), [true], 'she stays a moment');
    assert.ok(await until(1, () => rig.asked(a).length === 2));
    assert.deepEqual(rig.asked(a), [true, false]);
  } finally {
    rig.close();
  }
});

test('a line of her own brings her near from its first sound to its end, over a long pause between two sentences and a pat during it; an answer does not', async () => {
  const rig = await closeupRig({ render_camera_auto_closeup: 'events' }, ['own-1', 'own-2']);
  try {
    const a = await rig.connect();
    rig.clause(a, 'answer', 'started');
    await sleep(200);
    rig.clause(a, 'answer', 'ended');
    assert.deepEqual(rig.asked(a), [], 'an answer');
    rig.clause(a, 'own-1', 'started');
    assert.ok(await until(0.5, () => rig.asked(a).length === 1), 'at its first sound');
    rig.touch(a, 'pat', 'began');
    rig.touch(a, 'pat', 'ended');
    rig.clause(a, 'own-1', 'ended');
    await sleep(2200);
    rig.clause(a, 'own-2', 'started');
    await sleep(1800);
    assert.deepEqual(rig.asked(a), [true], 'the line goes on');
    rig.clause(a, 'own-2', 'ended');
    assert.ok(await until(2, () => rig.asked(a).length === 2));
    assert.deepEqual(rig.asked(a), [true, false]);
  } finally {
    rig.close();
  }
});

test('nothing brings her near while the setting is off or she is hidden; turned off or hidden during a pat, she goes back at once', async () => {
  const rig = await closeupRig({}, ['own']);
  try {
    const a = await rig.connect();
    const both = async () => {
      rig.touch(a, 'pat', 'began');
      rig.clause(a, 'own', 'started');
      await sleep(200);
      rig.touch(a, 'pat', 'ended');
      rig.clause(a, 'own', 'ended');
    };
    await both();
    rig.save({ render_camera_auto_closeup: 'events' });
    rig.link.setVisible(false);
    await both();
    assert.deepEqual(rig.asked(a), []);
    rig.link.setVisible(true);
    rig.touch(a, 'pat', 'began');
    assert.ok(await until(1, () => rig.asked(a).length === 1));
    rig.camera.closeup.end();
    assert.ok(await until(0.5, () => rig.asked(a).length === 2));
    rig.touch(a, 'pat', 'ended');
    await sleep(1800);
    assert.deepEqual(rig.asked(a), [true, false], 'and no timer is left');
  } finally {
    rig.close();
  }
});

test('after a link loss only a new line can bring her back into close-up', async () => {
  const rig = await closeupRig({ render_camera_auto_closeup: 'events' }, ['next']);
  try {
    const first = await rig.connect();
    rig.touch(first, 'pat', 'began');
    assert.ok(await until(1, () => rig.asked(first).length === 1));
    first.close();
    assert.ok(await until(2, () => !rig.link.connected));
    const again = await rig.connect();
    assert.ok(await until(1, () => rig.asked(again).length === 1));
    rig.camera.ownLine(true);
    await new Promise<void>((resolve) => rig.link.sendSetRender({ camera: { zoom: 1, size: 1, rise: 0 } }, () => resolve()));
    assert.deepEqual(rig.asked(again), [false]);
    rig.clause(again, 'next', 'started');
    assert.ok(await until(1, () => rig.asked(again).length === 2));
    assert.deepEqual(rig.asked(again), [false, true]);
  } finally {
    rig.close();
  }
});
