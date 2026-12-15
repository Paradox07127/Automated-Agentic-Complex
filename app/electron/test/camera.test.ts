// The camera, the poses and the menu's pose items (src/common/camera-*.ts, src/main/camera/); fake links,
// fake clocks and temporary config files only.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CameraCloseupPolicy, sessionsShown } from '../src/common/camera-closeup.ts';
import { bustBoxPayload, cameraSettings, clampCamera, committed, gestured, liveRenderPayload, savedCamera, savedFraming } from '../src/common/camera-model.ts';
import type { ActionRow } from '../src/common/c3.ts';
import { CameraCloseupDriver, watchSessionsShown } from '../src/main/camera/closeup.ts';
import { AvatarCamera, type CameraPorts } from '../src/main/camera/gesture.ts';
import { AvatarPoses, desktopPoses, linkPoses, poseMenu, poseMenuActions, type PosePorts, wheelPose } from '../src/main/camera/pose.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';
import { renderArguments } from '../src/main/renderer/supervisor.ts';
import { settle } from './wait.ts';

/** 半身's box as its rows default. */
const BOX = { head: 0.62, size: 1, rise: 0 };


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

test('CameraCloseupPolicy: on 0.8 s after the panel shows, off 3 s after it hides, again on a new link, nothing without the setting', () => {
  const p = new CameraCloseupPolicy();
  assert.equal(p.update('session', true, 7, true, 10), null);
  assert.equal(p.nextCheck(10), 10.8);
  assert.equal(p.update('session', true, 7, true, 10.79), null);
  assert.equal(p.update('session', true, 7, true, 10.8), true);
  // Not delivered: asked again.
  assert.equal(p.update('session', true, 7, true, 10.9), true);
  p.sent(true, 7);
  assert.equal(p.update('session', true, 7, true, 11), null);
  assert.equal(p.nextCheck(11), 12);
  // A new connection of the same process may still hold it: sent again.
  assert.equal(p.update('session', true, 8, true, 11.5), true);
  p.sent(true, 8);
  // A hide shorter than 3 s changes nothing.
  assert.equal(p.update('session', false, 8, true, 12), null);
  assert.equal(p.nextCheck(12), 13);
  assert.equal(p.update('session', true, 8, true, 14), null);
  assert.equal(p.update('session', false, 8, true, 15), null);
  assert.equal(p.nextCheck(17.5), 18);
  assert.equal(p.update('session', false, 8, true, 18), false);
  p.sent(false, 8);
  assert.equal(p.nextCheck(18), null);
  // Without a link or `camera_free` nothing goes out; the setting off ends a held one.
  const q = new CameraCloseupPolicy();
  q.update('session', true, null, true, 0);
  assert.equal(q.update('session', true, null, true, 1), null);
  assert.equal(q.update('session', true, 3, false, 1), null);
  assert.equal(q.update('off', true, 3, true, 1), null);
  assert.equal(q.update('session', true, 3, true, 1), true);
  q.sent(true, 3);
  assert.equal(q.update('off', true, 3, true, 2), false);
  assert.equal(q.update(undefined, true, 4, true, 2), false);
});

test('sessionsShown: the 今天 page on its running sessions or on a selection', () => {
  assert.equal(sessionsShown('/overview?focus=running'), true);
  assert.equal(sessionsShown('/overview?sel=s1&focus=task-s1'), true);
  assert.equal(sessionsShown('/overview?sel=s1&focus=task-s1&theme=light'), true);
  assert.equal(sessionsShown('/overview?focus=page'), false);
  assert.equal(sessionsShown('/overview'), false);
  assert.equal(sessionsShown('/overview?focus=timeline'), false);
  assert.equal(sessionsShown('/overviewx?focus=running'), false);
  assert.equal(sessionsShown('/chat'), false);
  assert.equal(sessionsShown(null), false);
});

test('camera model: a gesture turns 0.4° a point and multiplies the zoom, clamped; 完成 rounds to 0.5° away from zero', () => {
  assert.deepEqual(gestured({ yaw: 10, pitch: 0, zoom: 1 }, 5, 10, 1.5), { yaw: 12, pitch: -4, zoom: 1.5 });
  assert.deepEqual(gestured({ yaw: 179, pitch: 19, zoom: 3 }, 100, -100, 2), { yaw: 180, pitch: 20, zoom: 4 });
  assert.deepEqual(gestured({ yaw: -179, pitch: -19, zoom: 1.2 }, -100, 100, 0.1), { yaw: -180, pitch: -20, zoom: 1 });
  assert.deepEqual(committed({ yaw: 12.26, pitch: -0.25, zoom: 1.37 }), { yaw: 12.5, pitch: -0.5, zoom: 1.37 });
  assert.deepEqual(committed({ yaw: 0.2, pitch: 7.74, zoom: 1 }), { yaw: 0, pitch: 7.5, zoom: 1 });
  assert.deepEqual(cameraSettings({ yaw: 12.5, pitch: -3, zoom: 1.37 }),
    { render_camera_yaw: 12.5, render_camera_pitch: -3, render_camera_zoom: 1.37 });
});

test('camera model: 半身 clamps pitch to ±30, a zoom in divides its distance, keeps distance and fov in range, stores bust_camera_*', () => {
  assert.deepEqual(gestured({ yaw: 0, pitch: 19, distance: 1, fov: 35, ...BOX }, 0, -50, 1, 'bust'), { yaw: 0, pitch: 30, distance: 1, fov: 35, ...BOX });
  assert.deepEqual(gestured({ yaw: 0, pitch: 0, zoom: 2 }, 0, 0, 2, 'bust'), { yaw: 0, pitch: 0, distance: 0.5, fov: 35, ...BOX });
  assert.deepEqual(gestured({ yaw: 0, pitch: 0, distance: 2, fov: 35, ...BOX }, 0, 0, 0.1, 'bust'), { yaw: 0, pitch: 0, distance: 3, fov: 35, ...BOX });
  assert.deepEqual(committed({ yaw: 0.2, pitch: -25.3, distance: 0.1, fov: 90, ...BOX }, 'bust'), { yaw: 0, pitch: -25.5, distance: 0.5, fov: 60, ...BOX });
  // 全身 has no distance or fov.
  assert.deepEqual(committed({ yaw: 0, pitch: -25, zoom: 2, distance: 1, fov: 40 }), { yaw: 0, pitch: -20, zoom: 2 });
  assert.deepEqual(cameraSettings({ yaw: 3, pitch: -25, distance: 1.5, fov: 40 }, 'bust'),
    { bust_camera_yaw: 3, bust_camera_pitch: -25, bust_camera_distance: 1.5, bust_camera_fov: 40 });
});

test('camera model: savedCamera and liveRenderPayload read config.json as the renderer reads its launch arguments', () => {
  assert.deepEqual(savedCamera({}), { yaw: 0, pitch: 0, zoom: 1 });
  assert.deepEqual(savedCamera({ render_camera_yaw: -12.3, render_camera_pitch: 25, render_camera_zoom: 2.5 }), { yaw: -12.5, pitch: 0, zoom: 2.5 });
  // Only numbers and zooms in 1…4.
  assert.deepEqual(savedCamera({ render_camera_yaw: '30', render_camera_pitch: 'x', render_camera_zoom: 5 }), { yaw: 0, pitch: 0, zoom: 1 });
  // Rounded before the range check, as the renderer's launch arguments are.
  assert.deepEqual(savedCamera({ render_camera_yaw: 180.2, render_camera_pitch: -20.2 }), { yaw: 180, pitch: -20, zoom: 1 });
  assert.deepEqual(liveRenderPayload({ render_camera_yaw: -180.2 }).camera, { yaw: -180, pitch: 0, zoom: 1, sway: false, track: 'stage', framing: 'full' });
  assert.deepEqual(liveRenderPayload({}), {
    stations: { motion: true, amount: 1, speed: 1, follow: 0.5 },
    camera: { yaw: 0, pitch: 0, zoom: 1, sway: false, track: 'stage', framing: 'full' },
    light: { yaw: 0, pitch: 0, strength: 1 }, outline: 'original', facing: 'auto', grounding: { mode: 'cast' },
    dof: { mode: 'off' } });
  assert.deepEqual(liveRenderPayload({ render_camera_mode: 'document', render_camera_yaw: 45, render_camera_pitch: -7.5, render_camera_zoom: 1.5,
    render_camera_sway: true, render_camera_track: 'off', framing: 'bust', bust_camera_yaw: -30.2, bust_camera_pitch: 25, bust_camera_distance: 2,
    bust_camera_fov: 50, render_light_yaw: 15, render_light_pitch: -10,
    render_light_strength: 1.25, render_outline: 'subtle', render_facing_mode: 'side', render_ground_shadow: 'off',
    render_dof: 'closeup' }), {
    stations: { motion: true, amount: 1, speed: 1, follow: 0.5 },
    camera: { yaw: -30, pitch: 25, distance: 2, fov: 50, ...BOX, sway: true, track: 'off', framing: 'bust', edge: 'auto' },
    light: { yaw: 15, pitch: -10, strength: 1.25 }, outline: 'subtle', facing: 'side', grounding: { mode: 'off' },
    dof: { mode: 'closeup' } });
  assert.deepEqual(liveRenderPayload({ render_ground_shadow: 'contact' }).grounding, { mode: 'contact' });
});

test('camera model: a negative quarter-degree tie rounds as the renderer\'s launch arguments round it', () => {
  for (const s of [{ framing: 'bust', bust_camera_pitch: -30.25, bust_camera_yaw: -10.25 },
    { render_camera_pitch: -20.25, render_camera_yaw: -180.25 }, { render_camera_pitch: -3.75, render_camera_yaw: 7.25 }]) {
    const args = renderArguments(s, '/p'), arg = (flag: string) => Number(args[args.indexOf(flag) + 1]);
    const { yaw, pitch } = liveRenderPayload(s).camera as { yaw: number; pitch: number };
    assert.deepEqual([yaw, pitch], [arg('--agentic-complex-camera-yaw'), arg('--agentic-complex-camera-pitch')], JSON.stringify(s));
    assert.deepEqual([savedCamera(s).yaw, savedCamera(s).pitch], [yaw, pitch], JSON.stringify(s));
  }
});

test('camera model: 半身\'s box is three more fields of its camera, kept in their rows, and goes out by itself for her hello', () => {
  assert.deepEqual(clampCamera({ yaw: 0, pitch: 0, distance: 1, fov: 35, head: 0.9, size: 0.1, rise: 2 }, 'bust'),
    { yaw: 0, pitch: 0, distance: 1, fov: 35, head: 0.75, size: 0.5, rise: 0.7 });
  assert.deepEqual(clampCamera({ yaw: 0, pitch: 0, zoom: 2, head: 0.5, size: 2, rise: 0.3 }), { yaw: 0, pitch: 0, zoom: 2 }, '全身 has none');
  assert.deepEqual(cameraSettings({ yaw: 0, pitch: 0, head: 0.5, size: 1.4, rise: 0.25 }, 'bust'),
    { bust_camera_yaw: 0, bust_camera_pitch: 0, bust_head: 0.5, bust_size: 1.4, bust_rise: 0.25 });
  assert.deepEqual(bustBoxPayload({ bust_head: 0.5, bust_size: 1.4, bust_rise: 0.25, bust_edge: 'cut' }), { camera: { head: 0.5, size: 1.4, rise: 0.25, edge: 'cut' } });
  assert.deepEqual(bustBoxPayload({ bust_rise: 9, bust_edge: 'frame' }), { camera: { ...BOX, edge: 'auto' } }, 'out of its row: the default');
  assert.equal((liveRenderPayload({ framing: 'full' }).camera as Record<string, unknown>).edge, undefined);
});

test('camera model: each framing reads its own camera', () => {
  const both = { render_camera_yaw: 10, render_camera_pitch: -5, render_camera_zoom: 1.5, bust_camera_yaw: -20, bust_camera_pitch: 28,
    bust_camera_distance: 2.5, bust_camera_fov: 25 };
  assert.deepEqual([savedFraming(both), savedCamera(both)], ['full', { yaw: 10, pitch: -5, zoom: 1.5 }]);
  assert.deepEqual([savedFraming({ ...both, framing: 'bust' }), savedCamera({ ...both, framing: 'bust' })],
    ['bust', { yaw: -20, pitch: 28, distance: 2.5, fov: 25, ...BOX }]);
  assert.deepEqual(savedCamera({ framing: 'bust' }), { yaw: 0, pitch: 0, distance: 1, fov: 35, ...BOX });
  // 28° is out of the 全身 range.
  assert.deepEqual(savedCamera({ render_camera_pitch: 28 }).pitch, 0);
  assert.equal(savedFraming({ framing: 'side' }), 'full');
  assert.deepEqual(Object.keys(liveRenderPayload({ ...both, framing: 'full' }).camera as Record<string, unknown>),
    ['yaw', 'pitch', 'zoom', 'sway', 'track', 'framing']);
});

/** A link for the closeup driver. */
function closeupLink(connected = true, capabilities = ['camera_free']) {
  const sent: boolean[] = [];
  return { connected, capabilities, deliver: true, sent, sendCloseup(on: boolean) { sent.push(on); return this.deliver; } };
}

test('CameraCloseupDriver: the session panel asks for the close-up after 0.8 s and ends it 3 s after it hides; again on a new avatar process', () => {
  const clock = new Clock(), link = closeupLink();
  let setting: unknown = 'session', pid = 501;
  const driver = new CameraCloseupDriver({ setting: () => setting, link, avatarPid: () => pid, now: clock.now, schedule: clock.schedule });
  driver.panel(true);
  assert.deepEqual(clock.pending, [0.8]);
  clock.advance(0.79);
  assert.deepEqual(link.sent, []);
  clock.advance(0.02);
  assert.deepEqual(link.sent, [true]);
  // Polls each second while it is held.
  assert.deepEqual(clock.pending, [0.99]);
  pid = 502;
  clock.advance(1);
  assert.deepEqual(link.sent, [true, true]);
  driver.panel(false);
  clock.advance(2.95);
  assert.deepEqual(link.sent, [true, true]);
  clock.advance(0.1);
  assert.deepEqual(link.sent, [true, true, false]);
  assert.deepEqual(clock.pending, []);
  // Setting off: nothing.
  setting = 'off';
  driver.panel(true);
  clock.advance(5);
  assert.deepEqual(link.sent, [true, true, false]);
  driver.stop();
  assert.deepEqual(clock.pending, []);
});

test('CameraCloseupDriver: with the setting off and none held, a shown panel schedules no check; refresh reads the setting again', () => {
  const clock = new Clock(), link = closeupLink();
  let setting: unknown = 'off', reads = 0;
  const driver = new CameraCloseupDriver({ setting: () => { reads++; return setting; }, link, avatarPid: () => 7, now: clock.now,
    schedule: clock.schedule });
  driver.panel(true);
  assert.deepEqual(clock.pending, []);
  clock.advance(5);
  assert.equal(reads, 1);
  setting = 'session';
  driver.refresh();
  assert.deepEqual(link.sent, [true]);
  driver.stop();
});

test('CameraCloseupDriver: without camera_free, a connection or a delivered line nothing is taken as sent', () => {
  const clock = new Clock();
  for (const link of [closeupLink(true, []), closeupLink(false)]) {
    const driver = new CameraCloseupDriver({ setting: () => 'session', link, avatarPid: () => 9, now: clock.now, schedule: clock.schedule });
    driver.panel(true);
    clock.advance(3);
    assert.deepEqual(link.sent, []);
    driver.stop();
  }
  const link = closeupLink();
  link.deliver = false;
  const driver = new CameraCloseupDriver({ setting: () => 'session', link, avatarPid: () => null, now: clock.now, schedule: clock.schedule });
  driver.panel(true);
  clock.advance(2.85);
  // Asked at 0.8 s and at each poll after it, since none was delivered.
  assert.deepEqual(link.sent, [true, true, true]);
  driver.stop();
});

/** A BrowserWindow with a hash route. */
class FakeWindow extends EventEmitter {
  visible = false;
  minimized = false;
  url = 'agentic://ui/main.html#/home';
  readonly webContents = Object.assign(new EventEmitter(), { getURL: () => this.url });
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
}

test('watchSessionsShown: the shown main window on the sessions route', () => {
  const win = new FakeWindow(), seen: boolean[] = [];
  watchSessionsShown(win, (shown) => seen.push(shown));
  win.visible = true;
  win.emit('show');
  assert.deepEqual(seen, []);
  win.url = 'agentic://ui/main.html#/overview?focus=running';
  win.webContents.emit('did-navigate-in-page');
  assert.deepEqual(seen, [true]);
  win.webContents.emit('did-navigate-in-page');
  win.minimized = true;
  win.emit('minimize');
  win.minimized = false;
  win.emit('restore');
  win.visible = false;
  win.emit('hide');
  win.visible = true;
  win.emit('show');
  win.emit('closed');
  assert.deepEqual(seen, [true, false, true, false, true, false]);
  const empty = new FakeWindow();
  empty.url = '';
  const emptySeen: boolean[] = [];
  watchSessionsShown(empty, (shown) => emptySeen.push(shown));
  empty.visible = true;
  assert.doesNotThrow(() => empty.emit('show'));
  assert.deepEqual(emptySeen, []);
});

/** Ports for AvatarCamera over a config object; `file` null makes it unreadable. */
function cameraSetup(o: { capabilities?: string[]; overlayOpen?: boolean; ack?: CommandResult | null; sent?: boolean; figure?: boolean;
  closeupZoom?: unknown } = {}) {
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

test('AvatarCamera.gesture: starts at the saved camera, sends live values, saves the rounded camera at ended and sends it with req', () => {
  const s = cameraSetup({ ack: { ok: true } });
  s.camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1 });
  assert.deepEqual(s.calls, []);
  s.camera.gesture({ phase: 'changed', dx: 3, dy: -1, zoom: 1.1 });
  s.camera.gesture({ phase: 'changed', dx: 3, dy: 0, zoom: 1 });
  s.camera.gesture({ phase: 'ended', dx: 0.1, dy: 0, zoom: 1 });
  assert.equal(s.calls[0], `live ${10 + 3 * 0.4} ${0 + 0.4} ${1 * 1.1}`);
  assert.equal(s.calls[1], `live ${10 + 3 * 0.4 + 3 * 0.4} ${0 + 0.4} ${1 * 1.1}`);
  assert.deepEqual(s.calls.slice(2), [
    'save {"render_camera_yaw":12.5,"render_camera_pitch":0.5,"render_camera_zoom":1.1}',
    'changed render_camera_pitch,render_camera_yaw,render_camera_zoom', 'set_render']);
  assert.deepEqual(s.renders[0]!.camera, { yaw: 12.5, pitch: 0.5, zoom: 1.1, sway: false, track: 'stage', framing: 'full' });
  assert.equal(s.renders[0]!.outline, 'subtle');
  // A gesture that changes nothing saves nothing but still sends the saved camera.
  s.calls.length = 0;
  s.camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1 });
  s.camera.gesture({ phase: 'ended', dx: 0, dy: 0, zoom: 1 });
  assert.deepEqual(s.calls, ['set_render']);
});

test('AvatarCamera.gesture: ignored while camera mode is open; a failed or unsent set_render restarts her; an unreadable file saves nothing', () => {
  const open = cameraSetup({ overlayOpen: true });
  open.camera.gesture({ phase: 'began', dx: 5, dy: 0, zoom: 1 });
  open.camera.gesture({ phase: 'ended', dx: 5, dy: 0, zoom: 1 });
  assert.deepEqual(open.calls, []);
  const failed = cameraSetup({ ack: { ok: false, reason: 'timeout' } });
  failed.camera.gesture({ phase: 'ended', dx: 5, dy: 0, zoom: 1 });
  assert.deepEqual(failed.calls.slice(-3), ['set_render', 'log camera render live fallback keys=render_camera_yaw why=timeout', 'restart']);
  const unsent = cameraSetup({ sent: false });
  unsent.camera.gesture({ phase: 'ended', dx: 0, dy: 0, zoom: 1 });
  assert.deepEqual(unsent.calls, ['set_render', 'log camera render live fallback keys= why=not_sent', 'restart']);
  const broken = cameraSetup();
  broken.state.file = null;
  broken.camera.commit({ yaw: 5, pitch: 0, zoom: 1 }, 'full');
  assert.deepEqual(broken.calls, ['log camera: config.json unreadable, not saved']);
});

test('AvatarCamera: camera mode begins on her figure at the saved camera with the host close-up zoom; its live, cancel and commit go out', () => {
  const s = cameraSetup({ ack: { ok: true } });
  assert.equal(s.camera.begin(), true);
  assert.deepEqual(s.begun, [{ visual: { x: 100, y: 50, w: 200, h: 400 }, value: { yaw: 10, pitch: 0, zoom: 1 }, closeupZoom: 2.2, framing: 'full' }]);
  s.camera.live({ yaw: 20, pitch: 1, zoom: 2 });
  s.camera.cancelled();
  s.camera.commit({ yaw: 20, pitch: 1, zoom: 2 }, 'full');
  assert.deepEqual(s.calls, ['live 20 1 2', 'set_render',
    'save {"render_camera_yaw":20,"render_camera_pitch":1,"render_camera_zoom":2}',
    'changed render_camera_pitch,render_camera_yaw,render_camera_zoom', 'set_render']);
  assert.deepEqual(s.renders[0]!.camera, { yaw: 10, pitch: 0, zoom: 1, sway: false, track: 'stage', framing: 'full' });
  assert.equal(cameraSetup({ capabilities: ['render_live'] }).camera.begin(), false);
  assert.equal(cameraSetup({ figure: false }).camera.begin(), false);
  const far = cameraSetup({ closeupZoom: 9 });
  far.camera.begin();
  assert.deepEqual((far.begun[0] as { closeupZoom: unknown }).closeupZoom, null);
});

test('AvatarCamera in 半身: a gesture moves and saves bust_camera_* only; camera mode begins on the bust camera and its lens goes live', () => {
  const s = cameraSetup({ ack: { ok: true } });
  s.state.file = { ...s.state.file, framing: 'bust', bust_camera_yaw: 0, bust_camera_pitch: 25, bust_camera_distance: 2, bust_camera_fov: 40, bust_head: 0.62, bust_size: 1, bust_rise: 0 };
  s.camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1 });
  s.camera.gesture({ phase: 'changed', dx: 5, dy: -20, zoom: 1 });
  s.camera.gesture({ phase: 'ended', dx: 0, dy: 0, zoom: 1 });
  // 25 + 8 is kept at 半身's 30.
  assert.deepEqual(s.calls, ['live 2 30 lens 2 40', 'save {"bust_camera_yaw":2,"bust_camera_pitch":30}',
    'changed bust_camera_pitch,bust_camera_yaw', 'set_render']);
  assert.deepEqual([s.state.file!.render_camera_yaw, s.state.file!.render_camera_pitch], [10, 0]);
  assert.deepEqual(s.renders[0]!.camera, { yaw: 2, pitch: 30, distance: 2, fov: 40, ...BOX, sway: false, track: 'stage', framing: 'bust', edge: 'auto' });
  s.calls.length = 0;
  s.camera.begin();
  assert.deepEqual(s.begun.at(-1), { visual: { x: 100, y: 50, w: 200, h: 400 }, value: { yaw: 2, pitch: 30, distance: 2, fov: 40, ...BOX }, closeupZoom: 2.2,
    framing: 'bust' });
  s.camera.live({ yaw: 2, pitch: 30, distance: 1.2, fov: 40 });
  s.camera.commit({ yaw: 2, pitch: 30, distance: 1.2, fov: 40 }, 'bust');
  assert.deepEqual(s.calls, ['live 2 30 lens 1.2 40', 'save {"bust_camera_distance":1.2}', 'changed bust_camera_distance', 'set_render']);
});

test('AvatarCamera: a gesture begun in 半身 saves the bust camera even when the framing turned 全身 before it ended', () => {
  const s = cameraSetup({ ack: { ok: true } });
  s.state.file = { ...s.state.file, framing: 'bust', bust_camera_yaw: 40, bust_camera_pitch: 25, bust_camera_distance: 2, bust_camera_fov: 40, bust_head: 0.62, bust_size: 1, bust_rise: 0 };
  s.camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1 });
  s.camera.gesture({ phase: 'changed', dx: 5, dy: 0, zoom: 1 });
  s.state.file = { ...s.state.file, framing: 'full' };
  s.camera.gesture({ phase: 'ended', dx: 0, dy: 0, zoom: 1 });
  assert.deepEqual(s.calls.filter((c) => c.startsWith('save')), ['save {"bust_camera_yaw":42}']);
  assert.deepEqual([s.state.file!.render_camera_yaw, s.state.file!.render_camera_pitch], [10, 0]);
});

const row = (id: string, pose: string | undefined, missing: string | null = null): ActionRow =>
  ({ id, name: id, section: 'pose', duration: null, trigger: '', required_reason: null, missing, ...(pose === undefined ? {} : { pose }) });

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

test('AvatarPoses.listed: a slot per pose name from the list; a stored lock on an available row goes out again', () => {
  const s = poseSetup();
  s.locks.set('aster', 'pose_sit');
  const slots = s.poses.listed('aster', [row('wave', undefined), row('pose_stand', 'stand'), row('pose_sit', 'sit'), row('pose_lie', 'lie', '缺资源')]);
  assert.deepEqual(slots, [
    { slot: 'stand', id: 'pose_stand', available: true, reason: null },
    { slot: 'akimbo', id: null, available: false, reason: '该角色未配置此姿态的原作动作' },
    { slot: 'sit', id: 'pose_sit', available: true, reason: null },
    { slot: 'floor', id: null, available: false, reason: '该角色未配置此姿态的原作动作' },
    { slot: 'lie', id: 'pose_lie', available: false, reason: '缺资源' }]);
  assert.deepEqual(s.calls, ['set_pose pose_sit true']);
  s.locks.set('aster', 'pose_lie');
  s.poses.listed('aster', [row('pose_lie', 'lie', '缺资源')]);
  assert.deepEqual(s.calls, ['set_pose pose_sit true']);
  // pose_state of another character is dropped; a new character's list forgets the last state.
  s.poses.state({ character: 'aster', id: 'pose_sit', locked: true });
  s.poses.state({ character: 'cedar', id: 'x', locked: false });
  assert.deepEqual([s.poses.current, s.poses.locked], ['pose_sit', true]);
  s.poses.listed('cedar', []);
  assert.deepEqual([s.poses.character, s.poses.current, s.poses.locked], ['cedar', null, false]);
});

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

test('pose menu: the slots with their titles only when one has a row; 自动 releases the lock, a held lock carries over, 锁定 toggles it', async () => {
  const s = poseSetup();
  assert.equal(poseMenu(s.poses), null);
  s.poses.listed('aster', [row('pose_stand', 'stand'), row('pose_sit', 'sit')]);
  s.poses.state({ character: 'aster', id: 'pose_stand', locked: true });
  const menu = poseMenu(s.poses)!;
  assert.deepEqual(menu.options.map((o) => `${o.slot}:${o.title}:${o.id}`),
    ['stand:站:pose_stand', 'akimbo:叉腰:null', 'sit:坐:pose_sit', 'floor:坐地:null', 'lie:躺:null']);
  assert.deepEqual([menu.current, menu.locked], ['pose_stand', true]);
  const actions = poseMenuActions(s.poses, () => {});
  actions.setPose('pose_sit');
  await settle(10);
  actions.setPose(null);
  await settle(10);
  actions.togglePoseLock();
  await settle(10);
  assert.deepEqual(s.calls.filter((c) => c.startsWith('set_pose')), ['set_pose pose_sit true', 'set_pose null false', 'set_pose pose_stand false']);
});

test('the desktop wheel\'s poses: the menu\'s titles, ids and reasons and the held id, null as the menu; its set fails with why', async () => {
  const s = poseSetup();
  assert.equal(desktopPoses(s.poses), null);
  s.poses.listed('aster', [row('pose_stand', 'stand'), row('pose_sit', 'sit', '缺资源')]);
  s.poses.state({ character: 'aster', id: 'pose_stand', locked: true });
  assert.deepEqual(desktopPoses(s.poses), { current: 'pose_stand', slots: [
    { title: '站', id: 'pose_stand', reason: null }, { title: '叉腰', id: null, reason: '该角色未配置此姿态的原作动作' },
    { title: '坐', id: 'pose_sit', reason: '缺资源' }, { title: '坐地', id: null, reason: '该角色未配置此姿态的原作动作' },
    { title: '躺', id: null, reason: '该角色未配置此姿态的原作动作' }] });
  // As the menu's: a held lock carries over, 自动 releases it.
  await wheelPose(s.poses, 'pose_stand');
  await wheelPose(s.poses, null);
  assert.deepEqual(s.calls.filter((c) => c.startsWith('set_pose')), ['set_pose pose_stand true', 'set_pose null false']);
  const f = poseSetup({ ok: false, reason: 'busy' });
  f.poses.listed('aster', []);
  await assert.rejects(wheelPose(f.poses, 'pose_sit'), { message: '角色正在执行其他动作' });
});

test('linkPoses: her lists reach AvatarPoses, the lock is read from and written to config.json pose_lock, other keys kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pose-')), path = join(dir, 'config.json');
  try {
    writeFileSync(path, JSON.stringify({ render_fps: '60', pose_lock: { cedar: 'pose_lie', aster: 'pose_sit' } }));
    const listeners: ((e: LinkEvent) => void)[] = [], sent: string[] = [];
    const link = {
      on: (l: (e: LinkEvent) => void) => { listeners.push(l); return () => {}; },
      sendSetPose: (id: string | null, lock: boolean, onResult?: (r: CommandResult) => void) => {
        sent.push(`${id} ${lock}`);
        onResult?.({ ok: true });
        return true;
      },
    };
    const poses = linkPoses({ link, configPath: path, log: () => {} });
    const actions = { v: 1 as const, type: 'actions', character: 'aster', switches: {}, actions: [row('pose_sit', 'sit')] };
    for (const l of listeners) l({ kind: 'message', message: { ...actions, error: 'not_ready' } });
    assert.equal(poses.character, null);
    for (const l of listeners) l({ kind: 'message', message: actions });
    assert.deepEqual(sent, ['pose_sit true']);
    await poses.set(null, false);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { pose_lock: { cedar: 'pose_lie' }, render_fps: '60' });
    await poses.set('pose_sit', true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).pose_lock, { cedar: 'pose_lie', aster: 'pose_sit' });
    // An unreadable file: no lock and nothing written over it.
    writeFileSync(path, '[1]');
    for (const l of listeners) l({ kind: 'message', message: actions });
    await poses.set('pose_sit', true);
    assert.equal(readFileSync(path, 'utf8'), '[1]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
