// The C3 messages HostLink handles beyond the handshake, actions and looks: each
// against the renderer fixtures over a fake renderer's connection.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { type C3Message, decodeLine } from '../src/common/c3.ts';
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
    await assert.rejects(link.setMotionOverrides('aster', { chains: {}, pools: {}, blend_in: {} }), { code: 'failed', message: '角色渲染进程无响应' });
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
