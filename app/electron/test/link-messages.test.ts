// The C3 messages HostLink handles beyond the handshake, actions and looks: each
// against the renderer fixtures over a fake renderer's connection.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock, test } from 'node:test';
import { type C3Message, CursorKinematics, decodeLine } from '../src/common/c3.ts';
import { CAMERA_OFFERS } from '../src/main/camera/shell.ts';
import { CAPTURE_OFFERS, MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink, type LinkOptions, type OfferedCapability } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
/** A second peer reaches only a link that listens: on Windows the link dials the renderer's pipe, one connection at a time. */
const LISTENING_LINK = process.platform === 'win32' ? "only macOS's link listens for connections; on Windows it dials the renderer's pipe" : false;

const ALL_AVATAR = ['ack', 'actions', 'touch', 'presentation', 'drop', 'surfaces', 'opacity', 'layering', 'poses', 'capture', 'camera_gesture',
  'motion_overrides', 'play_chain', 'pass_through', 'render_live', 'camera_free', 'camera_track', 'camera_bust', 'camera_lens', 'photo',
  'playback'];
/** index.ts's offers besides the surface ones. */
const OFFERS: OfferedCapability[] = ['pass_through', ...MOTION_OFFERS, ...CAPTURE_OFFERS, ...CAMERA_OFFERS];

async function withLink(extra: Partial<LinkOptions>, body: (link: HostLink, lines: string[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'l-')), lines: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l), ...extra });
  await link.start();
  link.rendererStarted();
  try {
    await body(link, lines);
  } finally {
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
async function attach(link: HostLink, hello: Record<string, unknown>, waitsOut?: string): Promise<FakeAvatar> {
  const a = new FakeAvatar(link, { waitsOut });
  a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: [], ...hello });
  assert.ok(await until(2, () => a.got.some((m) => m.type === 'fps_tier') && link.hello?.pid === hello.pid), `${a.got.map((m) => m.type)}`);
  return a;
}

test('hello: another peer\'s hello while a renderer is connected is refused and closed; the next renderer is taken once that one is gone', { skip: LISTENING_LINK }, async () => {
  const clicks: unknown[] = [];
  await withLink({ onClick: (c) => clicks.push(c) }, async (link, log) => {
    const first = await attach(link, { pid: 99 });
    const peer = new FakeAvatar(link);
    let peerClosed = false;
    peer.socket.on('close', () => { peerClosed = true; });
    peer.send({ type: 'hello', role: 'avatar', pid: 100, protocol: 1, character: 'aster', capabilities: [] });
    peer.send({ type: 'click', button: 'left', count: 2, x: 1, y: 1 });
    await until(2, () => peerClosed || link.hello?.pid !== 99);
    assert.equal(link.hello?.pid, 99, 'the connected renderer keeps the link');
    assert.ok(await until(2, () => peerClosed), log.join('\n'));
    assert.deepEqual(peer.got, [], 'the refused peer gets no hello');
    first.send({ type: 'click', button: 'left', count: 2, x: 1, y: 1 });
    assert.ok(await until(1, () => clicks.length > 0));
    assert.deepEqual(clicks, [{ kind: 'double' }], 'only the first renderer\'s click reaches the shell');
    first.close();
    assert.ok(await until(2, () => !link.connected));
    const next = await attach(link, { pid: 101 });
    assert.equal(link.hello?.pid, 101);
    next.close();
  });
});

test('a renderer that connects again gets all the one before got at its connect, and agentd her capabilities again', async () => {
  const puts: unknown[] = [];
  const reports = rendererReports({ agentd: { request: async (_m, path, json) => {
    if (path === '/behavior/capabilities') puts.push(json);
    return { status: 200, body: Buffer.from('{}') };
  } }, agentdRunning: () => true, settings: () => ({ head_pat: false }), log: () => {}, companionLog: () => {}, stroke: () => {} });
  const remembered = { hiddenLayers: () => null, modSettings: () => ({ default: { tail: 1 } }), switches: () => ({ wave: false }) };
  await withLink({ ...reports.options, remembered }, async (link) => {
    link.on(reports.linkEvent);
    // Kept by the link from before any renderer connects.
    link.setVisible(false);
    link.setSystemPaused(true);
    const session = async (pid: number) => {
      const a = new FakeAvatar(link, { replies: true });
      a.send({ type: 'hello', role: 'avatar', pid, protocol: 1, character: 'aster', capabilities: ['touch', 'mod_settings', 'actions'] });
      const at = puts.length;
      assert.ok(await until(2, () => ['set_visible', 'fps_tier', 'touch_settings', 'set_mod_settings'].every((t) => a.types().includes(t))), `${a.types()}`);
      a.send({ type: 'actions', character: 'aster', actions: [], switches: { wave: true }, behavior_capabilities: { short_walk: null } });
      assert.ok(await until(2, () => a.types().includes('set_action_switches') && puts.length === at + 1), `${a.types()} puts=${puts.length}`);
      const got = a.got.map(({ req: _req, ...m }) => m);
      a.close();
      assert.ok(await until(2, () => !link.connected));
      return got;
    };
    const first = await session(99);
    assert.deepEqual(first.map((m) => m.type), ['hello', 'set_visible', 'fps_tier', 'touch_settings', 'set_mod_settings', 'set_action_switches']);
    assert.deepEqual(first.find((m) => m.type === 'fps_tier'), { v: 1, type: 'fps_tier', tier: 'paused', fps: 0, user_fps: 60, battery_low: true });
    assert.deepEqual(await session(100), first);
    assert.deepEqual(puts, [{ character_id: 'aster', capabilities: { short_walk: null } }, { character_id: 'aster', capabilities: { short_walk: null } }]);
  });
});

test('inbound: presentation_state for the shown character only; the open speeches end as connection_lost with the link', async () => {
  const states: unknown[] = [], playbacks: Record<string, unknown>[] = [];
  await withLink({ onPresentationState: (s) => states.push(s), onPlayback: (p) => playbacks.push(p) }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['presentation', 'playback'] });
    const state = { req: 3, character: 'aster', phase: 'applied', frame: 120, expressions: ['smile'], expression: 'smile',
      weather_supported: true, face_effect_supported: false, coverage: { drops: 0.2, wetness: 0.1, snow: 0 },
      facial_animation: { id: 'face_source', time: 1, completed: false } };
    a.send({ type: 'presentation_state', ...state, character: 'cedar' });
    a.send({ type: 'presentation_state', ...state });
    assert.ok(await until(1, () => states.length === 1));
    assert.deepEqual(states, [state]);
    assert.deepEqual(log.filter((l) => l.startsWith('rejected type=presentation_state')), ['rejected type=presentation_state why=character']);
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c1', state: 'buffering', sample: 2400, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's2', clause_id: null, state: 'started', sample: 0, rate: 24000 });
    a.send({ type: 'playback', speech_id: 's2', clause_id: null, state: 'ended', sample: 900, rate: 24000 });
    assert.ok(await until(1, () => playbacks.length === 4));
    a.close();
    assert.ok(await until(2, () => playbacks.length === 5));
    assert.deepEqual(playbacks[4], { speech_id: 's1', clause_id: 'c1', state: 'interrupted', reason: 'connection_lost', sample: 2400, rate: 48000 });
  });
});

test('inbound: a message that breaks its definition or whose handling throws is dropped with a log line and the link keeps reading', async () => {
  const playbacks: Record<string, unknown>[] = [];
  let thrown = false;
  const onPlayback = (p: Record<string, unknown>) => {
    if (!thrown && p.speech_id === 'bad') { thrown = true; throw new TypeError('not a list'); }
    if (p.speech_id === 's1') playbacks.push(p);
  };
  await withLink({ onPlayback }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['playback'] });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0 });
    a.send({ type: 'playback', speech_id: 'bad', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => playbacks.length === 1), log.join('\n'));
    assert.ok(log.includes('rejected type=playback why=missing rate'), log.join('\n'));
    assert.ok(log.includes('rejected type=playback why=not a list'), log.join('\n'));
    assert.equal(link.hello?.pid, 99);
    a.close();
  });
});

const withoutReq = (m: C3Message | undefined) => {
  if (m === undefined) return undefined;
  const { req: _r, ...rest } = m;
  return rest;
};

test('requests with replies: ack results, capture and set_motion_overrides, and a dropped link', async () => {
  await withLink({ offers: OFFERS, onPoseState: () => {} }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [...ALL_AVATAR, 'placement'] });
    const results: unknown[] = [];
    assert.ok(link.sendSetRender({ outline: 'subtle' }, (r) => results.push(['render', r])));
    assert.ok(link.sendSetPose('pose_sit_chair', true, (r) => results.push(['pose', r])));
    assert.ok(link.sendSetPlacement({ ground: 64 }, (r) => results.push(['placement', r])));
    assert.ok(await until(1, () => a.last('set_placement') !== undefined));
    a.send({ type: 'ack', req: a.last('set_render')!.req, ok: true });
    a.send({ type: 'ack', req: a.last('set_pose')!.req, ok: false, error: 'busy' });
    a.send({ type: 'ack', req: a.last('set_placement')!.req, ok: false, error: 'busy' });
    assert.ok(await until(1, () => results.length === 3));
    assert.deepEqual(results, [['render', { ok: true }], ['pose', { ok: false, reason: 'busy' }], ['placement', { ok: false, reason: 'busy' }]]);

    const shot = link.capture();
    assert.ok(await until(1, () => a.last('capture') !== undefined));
    const req = a.last('capture')!.req;
    a.send({ type: 'captured', req, file: 'early.png', width: 1, height: 1 });
    a.send({ type: 'ack', req, ok: true });
    a.send({ type: 'captured', req, file: 'Endfield-aster-20261120-101010.png', width: 1080, height: 1920 });
    assert.deepEqual(await shot, { file: 'Endfield-aster-20261120-101010.png', width: 1080, height: 1920 });
    const busy = link.capture();
    assert.ok(await until(1, () => a.last('capture')!.req !== req));
    a.send({ type: 'ack', req: a.last('capture')!.req, ok: false, error: 'busy' });
    await assert.rejects(busy, { code: 'busy' });

    const overrides = { chains: { a_start: false }, pools: {}, blend_in: { a_start: 0.2 } };
    const saved = link.setMotionOverrides('aster', overrides);
    assert.ok(await until(1, () => a.last('set_motion_overrides') !== undefined));
    const mreq = a.last('set_motion_overrides')!.req;
    a.send({ type: 'ack', req: mreq, ok: true });
    a.send({ type: 'motion_overrides', req: mreq, character: 'aster', applied: { chains: 1, pools: 0, blend_in: 0 },
      adjusted: [{ kind: 'blend_in', key: 'a_start', reason: 'unknown_clip' }] });
    assert.deepEqual(await saved, { req: mreq, character: 'aster', applied: { chains: 1, pools: 0, blend_in: 0 },
      adjusted: [{ kind: 'blend_in', key: 'a_start', reason: 'unknown_clip' }], truncated: false });
    const refused = link.setMotionOverrides('aster', overrides);
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'set_motion_overrides').length === 2));
    a.send({ type: 'ack', req: a.last('set_motion_overrides')!.req, ok: false, error: 'busy' });
    await assert.rejects(refused, { message: '正在切换角色或动作尚未加载完成，请稍后再试' });

    // Everything open fails when the link drops.
    const lost: unknown[] = [];
    link.sendSetRender({ facing: 'front' }, (r) => lost.push(r));
    const shot2 = link.capture(), saved2 = link.setMotionOverrides('aster', overrides);
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'set_motion_overrides').length === 3));
    a.close();
    await assert.rejects(shot2, { code: 'failed', message: 'disconnected' });
    await assert.rejects(saved2, { message: '角色连接已断开' });
    assert.deepEqual(lost, [{ ok: false, reason: 'disconnected' }]);
    assert.equal(link.sendSetRender({ facing: 'front' }), false);
    await assert.rejects(link.capture(), { code: 'unsupported' });
  });
});

test("requests the renderer does not answer within C3's deadlines: play_chain's ack, capture and set_motion_overrides", async () => {
  await withLink({ offers: OFFERS, onPoseState: () => {}, timeScale: WAIT_OUT_SCALE }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ALL_AVATAR }, 'ack, capture and motion_overrides');
    const results: unknown[] = [];
    assert.ok(link.playChain('pc-1', 'aster', 'start_clip', 2, (r) => results.push(r)));
    assert.ok(await until(1, () => results.length === 1));
    assert.deepEqual(results, [{ ok: false, reason: 'timeout' }]);
    await assert.rejects(link.capture(), { code: 'timeout' });
    await assert.rejects(link.setMotionOverrides('aster', { chains: {}, pools: {}, blend_in: {} }), { code: 'failed', message: '角色画面无响应' });
    a.close();
  });
});

test('outbound gates: both sides list the capability', async () => {
  await withLink({}, async (link) => {
    await attach(link, { pid: 99, capabilities: ALL_AVATAR });
    // This link lists none of them.
    assert.equal(link.sendPassThrough([]), false);
    assert.equal(link.sendSetRender({ outline: 'subtle' }), false);
    assert.equal(link.sendCovered(null), false);
    assert.equal(link.sendSurfaces(0, []), false);
    assert.equal(link.sendSetPose(null, false), false);
    assert.equal(link.playChain('p', 'aster', 's'), false);
    await assert.rejects(link.capture(), { code: 'unsupported' });
    assert.ok(link.sendPresent('t', 'left', 'open'));
  });
  await withLink({ offers: OFFERS }, async (link) => {
    await attach(link, { pid: 99, capabilities: ['ack'] });
    assert.equal(link.sendPassThrough([]), false, 'the avatar does not list it');
  });
});

const FRAME = { type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, scale: 1, window_number: 7 };
const CAPSULES = { type: 'hit_capsules', frame: 1, space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] };

test('cursor: hit leaves out the above and pass-through rects of setHitExclusions; without them the line is as before', async () => {
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }) }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send(FRAME);
    a.send(CAPSULES);
    const hit = () => a.last('cursor')?.hit;
    assert.ok(await until(1, () => hit() === true));
    assert.ok(a.raw.includes('{"v":1,"type":"cursor","x":150,"y":200,"inside":true,"hit":true}'), a.raw.join('\n'));
    // Global points; a rect contains its min edges and leaves out the max ones.
    link.setHitExclusions({ above: [{ x: 1100, y: 1150, w: 100, h: 100 }], passThrough: [] });
    assert.ok(await until(1, () => hit() === false), 'above');
    link.setHitExclusions({ above: [{ x: 0, y: 0, w: 10, h: 10 }], passThrough: [] });
    assert.ok(await until(1, () => hit() === true), 'above elsewhere');
    link.setHitExclusions({ above: [], passThrough: [{ x: 1150, y: 1200, w: 5, h: 5 }] });
    assert.ok(await until(1, () => hit() === false), 'pass-through, min edge');
    link.setHitExclusions({ above: [], passThrough: [{ x: 1140, y: 1190, w: 10, h: 10 }] });
    assert.ok(await until(1, () => hit() === true), 'pass-through, max edge');
    // A drag holds it true.
    link.setHitExclusions({ above: [{ x: 1100, y: 1150, w: 100, h: 100 }], passThrough: [] });
    assert.ok(await until(1, () => hit() === false));
    a.send({ type: 'drag', phase: 'begin' });
    assert.ok(await until(1, () => hit() === true), 'drag');
    a.close();
    // A new connection starts without the last one's rects.
    const b = await attach(link, { pid: 100, capabilities: [] });
    b.send(FRAME);
    b.send(CAPSULES);
    assert.ok(await until(1, () => b.last('cursor')?.hit === true));
    b.close();
  });
});

test('cursor: while buttonsDown hit only stays on; a press held since a hit goes past the pass-through rects, not the above ones', async () => {
  let down = false;
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }), buttonsDown: () => down }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send(FRAME);
    // Fresh capsules, then the hit of a `cursor` three lines (CURSOR.keepalive apart) after the change.
    const hit = async () => {
      a.send(CAPSULES);
      const lines = () => a.got.filter((m) => m.type === 'cursor').length, n = lines();
      assert.ok(await until(1, () => lines() >= n + 3));
      return a.last('cursor')?.hit;
    };
    const on = { above: [], passThrough: [{ x: 1140, y: 1190, w: 20, h: 20 }] };
    const above = { above: [{ x: 1140, y: 1190, w: 20, h: 20 }], passThrough: [] };
    const none = { above: [], passThrough: [] };
    assert.equal(await hit(), true);
    link.setHitExclusions(on);
    assert.equal(await hit(), false, 'pass-through, no button');
    down = true;
    assert.equal(await hit(), false, 'pass-through, held since a miss');
    link.setHitExclusions(none);
    assert.equal(await hit(), false, 'a press that began off her');
    down = false;
    assert.equal(await hit(), true);
    down = true;
    assert.equal(await hit(), true, 'a press on her');
    link.setHitExclusions(on);
    assert.equal(await hit(), true, 'pass-through, held since a hit');
    link.setHitExclusions(above);
    assert.equal(await hit(), false, 'above, held since a hit');
    link.setHitExclusions(none);
    assert.equal(await hit(), false, 'held since the miss over the above rect');
    down = false;
    assert.equal(await hit(), true);
  });
});

test('cursor: clickThroughAll sends hit false except during a drag, off at first and kept across reconnects', async () => {
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }) }, async (link) => {
    assert.equal(link.clickThroughAll, false);
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send(FRAME);
    a.send(CAPSULES);
    const hit = () => a.last('cursor')?.hit;
    assert.ok(await until(1, () => hit() === true));
    link.clickThroughAll = true;
    assert.ok(await until(1, () => hit() === false), 'on');
    a.send({ type: 'drag', phase: 'begin' });
    assert.ok(await until(1, () => hit() === true), 'drag');
    a.send({ type: 'drag', phase: 'end' });
    assert.ok(await until(1, () => hit() === false), 'drag ended');
    a.close();
    const b = await attach(link, { pid: 100, capabilities: [] });
    b.send(FRAME);
    b.send(CAPSULES);
    assert.ok(await until(1, () => b.last('cursor') !== undefined));
    await sleep(200);
    assert.equal(b.last('cursor')!.hit, false, 'kept across a reconnect');
    assert.equal(link.clickThroughAll, true);
    link.clickThroughAll = false;
    assert.ok(await until(1, () => b.last('cursor')?.hit === true), 'off');
    b.close();
  });
});

test('cursor: while she acts for the user the pointer goes through her, apart from the user\'s own click-through switch', async () => {
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }) }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send(FRAME);
    a.send(CAPSULES);
    const hit = () => a.last('cursor')?.hit;
    assert.ok(await until(1, () => hit() === true));
    link.actingThrough = true;
    assert.ok(await until(1, () => hit() === false), 'acting');
    assert.equal(link.clickThroughAll, false);
    link.actingThrough = false;
    assert.ok(await until(1, () => hit() === true), 'done');
    a.close();
  });
});

test('companionCapabilities: the same list on every read, in the order the hello lists them', async () => {
  await withLink({ offers: OFFERS, cursor: () => ({ x: 0, y: 0 }), onTrace: () => {}, onDrop: () => {} }, async (link) => {
    assert.equal(link.companionCapabilities, link.companionCapabilities);
    assert.deepEqual(link.companionCapabilities, ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings',
      'trace', 'pointer', 'drop', 'pass_through', 'render_live', 'camera_free', 'camera_track', 'capture', 'motion_overrides', 'play_chain',
      'action_transport', 'photo', 'camera_bust', 'camera_lens']);
  });
});

/** Each sample of a fixed script, on a fake clock from `BASE` s and her capsules set at the ticks named: the pointer rests
 *  away, crosses onto her, rests on her, shakes off, rests while she sits down, and comes back. */
function cursorScript(i: number): { x: number; y: number } {
  if (i < 30) return { x: 1600, y: 1200 };
  if (i < 50) return { x: 1600 - (i - 29) * 22.5, y: 1200 };
  if (i < 200) return { x: 1150, y: 1200 };
  if (i < 220) return { x: 1150 + (i - 199) * 15 + (i % 2 === 1 ? 20 : -20), y: 1200 };
  if (i < 340) return { x: 1300, y: 1200 };
  return { x: 1300 - (i - 339) * 10, y: 1180 };
}
// Standing, she is 110 pt from the resting pointer, within `near`; sitting, 180, past its exit distance.
const STANDING = [{ ax: 1150, ay: 1100, bx: 1150, by: 1300, r: 40 }];
const SITTING = [{ ax: 1100, ay: 1180, bx: 1100, by: 1320, r: 20 }];
/** The script's `cursor` and `pointer` lines, as `tick c x,y,inside,hit` and `tick p speed,hover_ms,near,shake`. */
const SCRIPT_LINES = [
  '0 c 600,200,false,false', '6 c 600,200,false,false', '13 c 600,200,false,false', '19 c 600,200,false,false', '25 c 600,200,false,false',
  '30 p 270.00000000098225,0,false,false', '30 c 577.5,200,false,false', '31 c 555,200,false,false', '32 c 532.5,200,false,false',
  '33 c 510,200,false,false', '34 c 487.5,200,false,false', '35 c 465,200,false,false', '36 p 1349.9999999901775,0,false,false',
  '36 c 442.5,200,false,false', '37 c 420,200,false,false', '38 c 397.5,200,false,false', '39 c 375,200,false,false',
  '40 c 352.5,200,false,false', '41 c 330,200,false,false', '42 c 307.5,200,false,false', '43 p 1350.000000007367,0,true,false',
  '43 c 285,200,true,false', '44 c 262.5,200,true,false', '45 c 240,200,true,false', '46 c 217.5,200,true,false',
  '47 c 195,200,true,false', '48 c 172.5,200,true,true', '49 p 1350.0000000049113,17,true,false', '49 c 150,200,true,true',
  '55 p 0,117,true,false', '55 c 150,200,true,true', '62 p 0,233,true,false', '62 c 150,200,true,true', '69 p 0,350,true,false',
  '69 c 150,200,true,true', '75 p 0,450,true,false', '75 c 150,200,true,true', '81 p 0,550,true,false', '81 c 150,200,true,true',
  '88 p 0,667,true,false', '88 c 150,200,true,true', '94 p 0,767,true,false', '94 c 150,200,true,true', '100 p 0,867,true,false',
  '100 c 150,200,true,true', '107 p 0,983,true,false', '107 c 150,200,true,true', '114 p 0,1100,true,false', '114 c 150,200,true,true',
  '120 p 0,1200,true,false', '120 c 150,200,true,true', '126 p 0,1300,true,false', '126 c 150,200,true,true', '133 p 0,1417,true,false',
  '133 c 150,200,true,true', '139 p 0,1517,true,false', '139 c 150,200,true,true', '145 p 0,1617,true,false', '145 c 150,200,true,true',
  '152 p 0,1733,true,false', '152 c 150,200,true,true', '159 p 0,1850,true,false', '159 c 150,200,true,true', '165 p 0,1950,true,false',
  '165 c 150,200,true,true', '171 p 0,2050,true,false', '171 c 150,200,true,true', '178 p 0,2167,true,false', '178 c 150,200,true,true',
  '184 p 0,2267,true,false', '184 c 150,200,true,true', '190 p 0,2367,true,false', '190 c 150,200,true,true', '197 p 0,2483,true,false',
  '197 c 150,200,true,true', '200 c 145,200,true,true', '201 c 200,200,true,false', '202 c 175,200,true,true', '203 c 230,200,true,false',
  '204 p 1650.000000009004,0,true,true', '204 c 205,200,true,false', '205 c 260,200,true,false', '206 c 235,200,true,false',
  '207 c 290,200,true,false', '208 c 265,200,true,false', '209 c 320,200,false,false', '210 p 2220.0000000080763,0,true,true',
  '210 c 295,200,true,false', '211 c 350,200,false,false', '212 c 325,200,false,false', '213 c 380,200,false,false',
  '214 c 355,200,false,false', '215 c 410,200,false,false', '216 p 2219.9999999838474,0,false,true', '216 c 385,200,false,false',
  '217 c 440,200,false,false', '218 c 415,200,false,false', '219 c 470,200,false,false', '220 c 300,200,false,false',
  '223 p 2500.0000000136424,0,true,true', '227 c 300,200,false,false', '229 p 0,0,true,true', '234 c 300,200,false,false',
  '240 c 300,200,false,false', '246 c 300,200,false,false', '251 p 0,0,true,false', '253 c 300,200,false,false',
  '259 c 300,200,false,false', '265 c 300,200,false,false', '272 c 300,200,false,false', '279 c 300,200,false,false',
  '285 c 300,200,false,false', '291 c 300,200,false,false', '298 c 300,200,false,false', '304 c 300,200,false,false',
  '310 c 300,200,false,false', '317 c 300,200,false,false', '320 p 0,0,false,false', '324 c 300,200,false,false',
  '330 c 300,200,false,false', '336 c 300,200,false,false', '340 p 268.3281572980224,0,false,false', '340 c 290,180,true,false',
  '341 c 280,180,true,false', '342 c 270,180,true,false', '343 c 260,180,true,false', '344 c 250,180,true,false',
  '345 c 240,180,true,false', '346 c 230,180,true,false', '347 p 599.9999999956344,0,true,false', '347 c 220,180,true,false',
  '348 c 210,180,true,false', '349 c 200,180,true,false', '350 c 190,180,true,false', '351 c 180,180,true,false',
  '352 c 170,180,true,false', '353 c 160,180,true,false', '354 c 150,180,true,false', '355 c 140,180,true,false',
  '356 c 130,180,true,false', '357 c 120,180,true,true', '358 p 600.0000000032742,17,true,false', '358 c 110,180,true,true',
  '359 c 100,180,true,true', '360 c 90,180,true,true',
];

test('cursor and pointer: a fixed script of samples sends the lines it always did, and a pointer resting on her past a second samples no kinematics', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const kinematics = mock.method(CursorKinematics.prototype, 'sample');
  let point = cursorScript(0);
  try {
    await withLink({ cursor: () => point }, async (link) => {
      const a = await attach(link, { pid: 99, capabilities: ['pointer'] });
      a.send(FRAME);
      assert.ok(await until(1, () => link.avatarFrame !== null));
      const inner = link as unknown as { conn: { capsules: unknown[]; capsulesGlobal: boolean; capsulesAt: number };
        sampleCursor(): void; write(c: unknown, m: Record<string, unknown>): boolean };
      const sent: string[] = [], write = inner.write.bind(link), calls: number[] = [];
      let tick = 0;
      inner.write = (c, m) => {
        if (m.type === 'cursor') sent.push(`${tick} c ${m.x},${m.y},${m.inside},${m.hit}`);
        if (m.type === 'pointer') sent.push(`${tick} p ${m.speed},${m.hover_ms},${m.near},${m.shake}`);
        return write(c, m);
      };
      const BASE = 5000, real = performance.now;
      try {
        for (; tick <= 360; tick += 1) {
          const t = BASE + tick / 60;
          performance.now = () => t * 1000;
          if (tick === 0 || tick === 260) Object.assign(inner.conn, { capsules: tick === 0 ? STANDING : SITTING, capsulesGlobal: true });
          // Her renderer sends the same capsules each frame.
          inner.conn.capsulesAt = t;
          point = cursorScript(tick);
          const before = kinematics.mock.callCount();
          inner.sampleCursor();
          if (kinematics.mock.callCount() > before) calls.push(tick);
        }
      } finally {
        performance.now = real;
      }
      assert.deepEqual(sent, SCRIPT_LINES);      assert.deepEqual(calls.filter((i) => i >= 120 && i < 200), [], 'resting on her past a second');
      assert.deepEqual(calls.filter((i) => i >= 345 && i <= 360), [345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360]);
      a.close();
    });
  } finally {
    kinematics.mock.restore();
    mock.timers.reset();
  }
});

test('cursor and pointer: a still pointer that her body leaves, her box unchanged, stops hovering at once', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const sides = [{ ax: 100, ay: 100, bx: 100, by: 300, r: 20 }, { ax: 300, ay: 100, bx: 300, by: 300, r: 20 }];
  const withMiddle = [...sides, { ax: 200, ay: 150, bx: 200, by: 250, r: 20 }];
  try {
    await withLink({ cursor: () => ({ x: 200, y: 200 }) }, async (link) => {
      const a = await attach(link, { pid: 99, capabilities: ['pointer'] });
      a.send(FRAME);
      assert.ok(await until(1, () => link.avatarFrame !== null));
      const inner = link as unknown as { conn: { capsules: unknown[]; capsulesGlobal: boolean; capsulesAt: number };
        sampleCursor(): void; write(c: unknown, m: Record<string, unknown>): boolean };
      const hovers: number[] = [], write = inner.write.bind(link);
      inner.write = (c, m) => {
        if (m.type === 'pointer') hovers.push(m.hover_ms as number);
        return write(c, m);
      };
      const real = performance.now;
      try {
        // Two seconds on the capsule in her middle, then that capsule goes and the two at her sides stay.
        for (let tick = 0; tick < 240; tick += 1) {
          const t = 5000 + tick / 60;
          performance.now = () => t * 1000;
          Object.assign(inner.conn, { capsules: tick < 120 ? withMiddle : sides, capsulesGlobal: true, capsulesAt: t });
          inner.sampleCursor();
        }
      } finally {
        performance.now = real;
      }
      assert.ok(Math.max(...hovers) >= 1000, 'she was hovered for over a second');
      assert.equal(hovers.at(-1), 0);
      a.close();
    });
  } finally {
    mock.timers.reset();
  }
});

test('capture_looks: each example goes out as written and ends with its captured_looks once acked; busy, timeout and a lost link fail it', async () => {
  const request = readFileSync(join(EXAMPLES, 'companion-to-avatar-capture-looks.ndjson'), 'utf8').split('\n')
    .filter((l) => l.trim() !== '').map((l) => decodeLine(l)!).find((m) => m.type === 'capture_looks');
  const { v: _v, type: _t, req: _r, ...asked } = request!;
  const looks = asked as unknown as Parameters<HostLink['captureLooks']>[0];
  await withLink({ offers: ['capture_looks'] }, async (link) => {
    await assert.rejects(link.captureLooks(looks), { code: 'unsupported' });
    const a = await attach(link, { pid: 99, capabilities: ['ack', 'capture_looks'] });
    assert.ok((a.got[0]!.capabilities as string[]).includes('capture_looks'));
    const shot = link.captureLooks(looks);
    assert.ok(await until(1, () => a.last('capture_looks') !== undefined));
    const out = a.last('capture_looks')!;
    assert.deepEqual(withoutReq(out), withoutReq(request));
    a.send({ type: 'captured_looks', req: out.req, character: 'birch', width: 276, height: 256, written: ['early'] });
    a.send({ type: 'ack', req: out.req, ok: true });
    a.send({ type: 'captured_looks', req: out.req, character: 'birch', width: 276, height: 256, written: ['default', 'summer'] });
    assert.deepEqual(await shot, ['default', 'summer']);
    const busy = link.captureLooks(looks);
    assert.ok(await until(1, () => a.last('capture_looks')!.req !== out.req));
    a.send({ type: 'ack', req: a.last('capture_looks')!.req, ok: false, error: 'busy' });
    await assert.rejects(busy, { code: 'busy' });
    const lost = link.captureLooks(looks);
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'capture_looks').length === 3));
    a.close();
    await assert.rejects(lost, { code: 'failed', message: 'disconnected' });
  });
  await withLink({ offers: ['capture_looks'], timeScale: WAIT_OUT_SCALE }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['ack', 'capture_looks'] }, 'capture_looks');
    await assert.rejects(link.captureLooks(looks), { code: 'timeout' });
    a.close();
  });
});
