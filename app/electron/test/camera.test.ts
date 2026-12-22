import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionRow } from '../src/common/c3.ts';
import { AvatarCamera, type CameraPorts } from '../src/main/camera/gesture.ts';
import { AvatarPoses, type PosePorts } from '../src/main/camera/pose.ts';
import type { CommandResult } from '../src/main/renderer/link.ts';

/** A clock in seconds whose timers fire on `advance`, at least 1 ms after they were set as Node's do. */
class Clock {
  t = 0;
  private timers: { at: number; fire: () => void; live: boolean }[] = [];
  now = () => this.t;
  schedule = (seconds: number, fire: () => void) => {
    const timer = { at: this.t + Math.max(seconds, 0.001), fire, live: true };
    this.timers.push(timer);
    return () => { timer.live = false; };
  };
  get pending(): number[] { return this.timers.filter((x) => x.live).map((x) => Math.round((x.at - this.t) * 1000) / 1000); }
  advance(seconds: number) {
    const end = this.t + seconds;
    for (;;) {
      const next = this.timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.live = false;
      this.t = next.at;
      next.fire();
    }
    this.t = end;
  }
}

/** Ports for AvatarCamera over a config object; `file` null makes it unreadable. */
function cameraSetup(o: { capabilities?: string[]; overlayOpen?: boolean; ack?: CommandResult | null; sent?: boolean; figure?: boolean;
  closeupZoom?: unknown; connected?: boolean } = {}) {
  const calls: string[] = [];
  const state = { file: { render_camera_yaw: 10, render_camera_pitch: 0, render_camera_zoom: 1, render_outline: 'subtle' } as Record<string, unknown> | null,
    overlayOpen: o.overlayOpen ?? false };
  const renders: Record<string, unknown>[] = [];
  const begun: unknown[] = [];
  const read = () => {
    if (state.file === null) throw new Error('config.json is not an object');
    return state.file;
  };
  const ports: CameraPorts = {
    link: {
      capabilities: o.capabilities ?? ['render_live', 'camera_free'],
      lastPipeline: { v: 1, type: 'pipeline', render: { camera: { closeup_zoom: o.closeupZoom ?? 2.2 } } },
      connected: o.connected ?? false,
      sendCameraLive: (yaw, pitch, zoom, lens) => {
        calls.push(`live ${yaw} ${pitch}${zoom === undefined ? '' : ` ${zoom}`}${lens === undefined ? '' : ` lens ${lens.distance} ${lens.fov}`}`);
        return true;
      },
      sendSetRender: (payload, onResult) => {
        renders.push(payload);
        calls.push('set_render');
        if (o.ack !== undefined && o.ack !== null) onResult?.(o.ack);
        return o.sent ?? true;
      },
    },
    settings: () => state.file ?? {},
    load: read,
    save: (values) => {
      calls.push(`save ${JSON.stringify(values)}`);
      state.file = { ...read(), ...values };
    },
    settingsChanged: (keys) => calls.push(`changed ${keys.join(',')}`),
    restartAvatar: () => calls.push('restart'),
    figure: () => (o.figure === false ? null : { x: 100, y: 50, w: 200, h: 400 }),
    overlay: { get open() { return state.overlayOpen; },
      begin: (visual, value, closeupZoom, framing) => { begun.push({ visual, value, closeupZoom, framing }); } },
    log: (line) => calls.push(`log ${line}`),
  };
  return { camera: new AvatarCamera(ports), calls, state, renders, begun };
}

test('AvatarCamera.gesture: ignored while camera mode is open; a failed or unsent set_render restarts her; an unreadable file saves nothing', () => {
  const open = cameraSetup({ overlayOpen: true });
  open.camera.gesture({ phase: 'began', dx: 5, dy: 0, zoom: 1 });
  open.camera.gesture({ phase: 'ended', dx: 5, dy: 0, zoom: 1 });
  assert.deepEqual(open.calls, []);
  const failed = cameraSetup({ ack: { ok: false, reason: 'timeout' } });
  failed.camera.gesture({ phase: 'ended', dx: 5, dy: 0, zoom: 1 });
  assert.deepEqual(failed.calls.slice(-3), ['set_render', 'log camera render live fallback keys=render_camera_yaw why=timeout', 'restart']);
  const busy = cameraSetup({ ack: { ok: false, reason: 'timeout' }, connected: true });
  busy.camera.gesture({ phase: 'ended', dx: 5, dy: 0, zoom: 1 });
  assert.deepEqual(busy.calls.slice(-5), ['set_render', 'log camera render live resend keys=render_camera_yaw why=timeout', 'set_render',
    'log camera render live fallback keys=render_camera_yaw why=timeout', 'restart']);
  const unsent = cameraSetup({ sent: false });
  unsent.camera.gesture({ phase: 'ended', dx: 0, dy: 0, zoom: 1 });
  assert.deepEqual(unsent.calls, ['set_render', 'log camera render live fallback keys= why=not_sent', 'restart']);
  const broken = cameraSetup();
  broken.state.file = null;
  broken.camera.commit({ yaw: 5, pitch: 0, zoom: 1 }, 'full');
  assert.deepEqual(broken.calls, ['log camera: config.json unreadable, not saved']);
});

const row = (id: string, pose: ActionRow['pose'], missing: string | null = null): ActionRow =>
  ({ id, name: id, section: 'idle', duration: null, trigger: '', required_reason: null, missing, ...(pose === undefined ? {} : { pose }) });

/** Ports for AvatarPoses; `answer` decides each set_pose's ack, null for none. */
function poseSetup(answer: CommandResult | null = { ok: true }, sent = true) {
  const clock = new Clock(), calls: string[] = [], locks = new Map<string, string>();
  const ports: PosePorts = {
    setPose: (id, lock, done) => {
      calls.push(`set_pose ${id} ${lock}`);
      if (sent && answer !== null) done(answer);
      return sent;
    },
    lock: (character) => locks.get(character) ?? null,
    setLock: (character, id) => {
      calls.push(`lock ${character}=${id}`);
      if (id === null) locks.delete(character);
      else locks.set(character, id);
    },
    schedule: clock.schedule,
  };
  return { poses: new AvatarPoses(ports), calls, locks, clock };
}

test('AvatarPoses.set: stores the lock once the avatar acks ok; refusals, no reply and no character throw their error texts', async () => {
  const s = poseSetup();
  await assert.rejects(s.poses.set('pose_sit', true), { message: '当前版本角色不支持姿态设置' });
  s.poses.listed('aster', [row('pose_sit', 'sit')]);
  await s.poses.set('pose_sit', true);
  await s.poses.set(null, false);
  assert.deepEqual(s.calls, ['set_pose pose_sit true', 'lock aster=pose_sit', 'set_pose null false', 'lock aster=null']);
  for (const [reason, text] of [['invalid', '角色不支持该姿态'], ['busy', '角色正在执行其他动作'], ['disconnected', '角色连接已断开'],
    ['unsupported', '当前版本角色不支持姿态设置'], ['timeout', '角色渲染进程无响应'], ['odd', '未能切换至该姿态']]) {
    const f = poseSetup({ ok: false, reason: reason! });
    f.poses.listed('aster', []);
    await assert.rejects(f.poses.set('pose_sit', true), { message: text });
    assert.deepEqual(f.calls, ['set_pose pose_sit true']);
  }
  const unsent = poseSetup({ ok: true }, false);
  unsent.poses.listed('aster', []);
  await assert.rejects(unsent.poses.set('pose_sit', false), { message: '当前版本角色不支持姿态设置' });
  const silent = poseSetup(null);
  silent.poses.listed('aster', []);
  const waiting = silent.poses.set('pose_sit', false);
  assert.deepEqual(silent.clock.pending, [2]);
  silent.clock.advance(2);
  await assert.rejects(waiting, { message: '角色渲染进程无响应' });
});
