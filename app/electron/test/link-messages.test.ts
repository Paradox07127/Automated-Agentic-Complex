// The C3 messages HostLink handles beyond the handshake, actions and looks: each
// against the renderer fixtures over a fake renderer's connection.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { type C3Message, decodeLine } from '../src/common/c3.ts';
import { liveRenderPayload, stationsPayload } from '../src/common/camera-model.ts';
import { CAMERA_OFFERS } from '../src/main/camera/shell.ts';
import { CAPTURE_OFFERS, MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink, type LinkOptions, type OfferedCapability } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
/** A second peer reaches only a link that listens: on Windows the link dials the renderer's pipe, one connection at a time. */
const LISTENING_LINK = process.platform === 'win32' ? "only macOS's link listens for connections; on Windows it dials the renderer's pipe" : false;

/** The example lines of these types in the files of one direction, each with its file. */
function examples(prefix: 'avatar-to-companion' | 'companion-to-avatar', types: string[]): { file: string; m: C3Message }[] {
  return readdirSync(EXAMPLES).filter((f) => f.startsWith(prefix) && f.endsWith('.ndjson')).sort().flatMap((file) =>
    readFileSync(join(EXAMPLES, file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => ({ file, m: decodeLine(l)! }))
      .filter(({ m }) => types.includes(m.type)));
}

const ALL_AVATAR = ['ack', 'actions', 'touch', 'presentation', 'drop', 'surfaces', 'opacity', 'layering', 'poses', 'capture', 'camera_gesture',
  'motion_overrides', 'play_chain', 'pass_through', 'render_live', 'camera_free', 'camera_track', 'camera_bust', 'camera_lens', 'photo',
  'playback', 'stations'];
/** index.ts's offers besides the surface ones. */
const OFFERS: OfferedCapability[] = ['pass_through', ...MOTION_OFFERS, ...CAPTURE_OFFERS, ...CAMERA_OFFERS];
const BASE = ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'];

async function withLink(extra: Partial<LinkOptions>, body: (link: HostLink, lines: string[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'l-')), lines: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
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

test('hello: without the new callbacks it is the same line as before; with them it lists their capabilities in a fixed order', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['touch', 'surfaces', 'presentation'] });
    assert.equal(a.raw[0], '{"v":1,"type":"hello","role":"companion","pid":4242,"protocol":1,'
      + '"capabilities":["capsules_global","watchdog","actions","keep_clear","action_loop","layers","mod_settings"],"build":{"version":"t"}}');
    assert.ok(!a.got.some((m) => m.type === 'touch_settings'));
    a.close();
  });
  const none = () => {};
  await withLink({ onClick: none, onPresentationState: none, onSpeechCancelled: none, onPlayback: none, onSurfaceTrack: none, onDrop: none,
    onMotionStroke: none, onPoseState: none, onCameraGesture: none, offers: OFFERS,
    touchSettings: () => ({ regions: true, pat: true, pinch: false, greet: true }) }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['touch'] });
    assert.deepEqual(a.got[0]!.capabilities, [...BASE, 'presentation', 'drop', 'pass_through', 'render_live', 'touch', 'poses',
      'camera_free', 'camera_track', 'camera_gesture', 'capture', 'motion_overrides', 'play_chain', 'action_transport', 'photo', 'camera_bust',
      'camera_lens', 'surfaces', 'opacity', 'layering', 'window_play']);
    // touch_settings comes right after the fps tier.
    assert.ok(await until(1, () => a.got.length >= 3));
    assert.deepEqual(a.got.slice(1).map((m) => m.type), ['fps_tier', 'touch_settings']);
    assert.deepEqual(a.got[2], { v: 1, type: 'touch_settings', regions: true, pat: true, pinch: false, greet: true });
    a.close();
  });
});

test('onAvatarShown: after a shown renderer\'s hello and each set_visible true it acks; not for a hidden one', async () => {
  let shown = 0;
  await withLink({ onAvatarShown: () => { shown += 1; } }, async (link) => {
    const a = await attach(link, { pid: 99 });
    assert.ok(await until(1, () => shown === 1), `${shown}`);
    link.setVisible(false);
    assert.ok(await until(1, () => a.got.some((m) => m.type === 'set_visible')));
    a.close();
    const b = await attach(link, { pid: 100 });
    await sleep(100);
    assert.equal(shown, 1);
    b.replies = true;
    link.setVisible(true);
    assert.ok(await until(1, () => shown === 2), `${shown}`);
    b.close();
  });
});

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

const INBOUND = ['click', 'speech_cancelled', 'playback', 'track_surface', 'untrack_surface', 'attach', 'drop', 'motion.stroke', 'pose_state',
  'camera_gesture'];

test('inbound: every valid example of the callback messages reaches its callback with its fields; one without a field its handler reads is dropped and logged', async () => {
  const got: unknown[][] = [];
  const record = (type: string) => (...args: unknown[]) => got.push([type, ...args]);
  await withLink({ onClick: record('click'), onSpeechCancelled: record('speech_cancelled'), onPlayback: record('playback'),
    onSurfaceTrack: record('surface'), onDrop: record('drop'), onMotionStroke: record('motion.stroke'), onPoseState: record('pose_state'),
    onCameraGesture: record('camera_gesture'), touchSettings: () => ({ regions: true, pat: true, pinch: false, greet: true }), offers: OFFERS },
  async (link, log) => {
    const frame = { type: 'window_frame', frame: { x: 1000, y: 2000, w: 540, h: 780 }, scale: 2, window_number: 1 };
    const a = await attach(link, { pid: 99, capabilities: ALL_AVATAR });
    a.send(frame);
    const valid = examples('avatar-to-companion', INBOUND);
    assert.ok(valid.length >= 25, `${valid.length} examples`);
    for (const { file, m } of valid) {
      got.length = 0;
      a.send(m);
      assert.ok(await until(1, () => got.length === 1), `${file} ${JSON.stringify(m)}\n${log.slice(-3).join('\n')}`);
      const { v: _v, type: _t, ...body } = m;
      const at = { x: 1000 + (m.x as number), y: 2000 + (m.y as number) };
      const expected: Record<string, unknown[]> = {
        click: ['click', m.button === 'right' ? { kind: 'right', at } : m.count === 2 ? { kind: 'double' } : { kind: 'left', at, region: m.region ?? null }],
        speech_cancelled: ['speech_cancelled', m.speech_id, m.reason === 'client_cancel' ? 'client_cancel' : 'error'],
        playback: ['playback', body],
        track_surface: ['surface', { kind: 'track', trackId: m.track_id, windowId: m.window_id, generation: m.generation ?? null }],
        untrack_surface: ['surface', { kind: 'untrack', trackId: m.track_id }],
        attach: ['surface', { kind: 'attach', trackId: m.track_id }],
        drop: ['drop', { items: m.items, x: m.x, y: m.y, truncated: m.truncated ?? false }],
        'motion.stroke': ['motion.stroke', m.token, m.clip],
        pose_state: ['pose_state', { character: m.character, id: m.id, locked: m.locked }],
        camera_gesture: ['camera_gesture', { phase: m.phase, dx: m.dx, dy: m.dy, zoom: m.zoom }],
      };
      assert.deepEqual(got[0], expected[m.type], file);
    }
    // The two replies end the open request of their `req`, once its `ack` came.
    const replies = examples('avatar-to-companion', ['captured', 'motion_overrides']);
    assert.ok(replies.length >= 4, `${replies.length} replies`);
    for (const { file, m } of replies) {
      const open: Promise<unknown> = m.type === 'captured' ? link.capture()
        : link.setMotionOverrides(m.character as string, { chains: {}, pools: {}, blend_in: {} });
      const asked = m.type === 'captured' ? 'capture' : 'set_motion_overrides';
      const before = a.got.filter((g) => g.type === asked).length;
      assert.ok(await until(1, () => a.got.filter((g) => g.type === asked).length > before), file);
      const req = a.last(asked)!.req;
      a.send({ type: 'ack', req, ok: true });
      a.send({ ...m, req });
      const { v: _v, type: _t, ...body } = m;
      assert.deepEqual(await open, m.type === 'captured' ? { file: m.file, width: m.width, height: m.height } : { ...body, req, truncated: m.truncated ?? false }, file);
    }

    // A line without a field its handler reads is dropped with a log line; the link stays up.
    const lacking: [Record<string, unknown>, string][] = [
      [{ type: 'click', button: 'left', count: 1, x: 1 }, 'y'],
      [{ type: 'speech_cancelled', reason: 'client_cancel' }, 'speech_id'],
      [{ type: 'speech_cancelled', speech_id: 's', reason: 'unknown' }, 'reason'],
      [{ type: 'playback', speech_id: 's', clause_id: null, state: 'started', sample: 0 }, 'rate'],
      [{ type: 'track_surface', track_id: 't' }, 'window_id'],
      [{ type: 'untrack_surface' }, 'track_id'],
      [{ type: 'drop', x: 1, y: 2 }, 'items'],
      [{ type: 'motion.stroke', token: 't' }, 'clip'],
      [{ type: 'pose_state', character: 'aster', id: null }, 'locked'],
      [{ type: 'camera_gesture', phase: 'began', dx: 0, dy: 0 }, 'zoom'],
      [{ type: 'captured', req: 1, file: 'f.png', width: 1 }, 'height'],
      [{ type: 'motion_overrides', req: 1, character: 'aster', applied: { chains: 0, pools: 0, blend_in: 0 } }, 'adjusted'],
    ];
    got.length = 0;
    for (const [m] of lacking) a.send(m);
    a.send({ type: 'motion.stroke', token: 'sentinel', clip: 'c' });
    assert.ok(await until(1, () => got.length > 0));
    assert.deepEqual(got, [['motion.stroke', 'sentinel', 'c']]);
    for (const [m, why] of lacking) assert.ok(log.includes(`rejected type=${m.type} why=${why}`), `${m.type} ${why}: ${log.slice(-12).join(' | ')}`);
    assert.equal(link.hello?.pid, 99);
    a.close();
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

test('inbound: a playback with an unknown field and without the `reason` the link does not read reaches onPlayback', async () => {
  const playbacks: Record<string, unknown>[] = [];
  await withLink({ onPlayback: (p) => playbacks.push(p) }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['playback'] });
    const body = { speech_id: 's1', clause_id: 'c0', state: 'failed', sample: 0, rate: 48000, extra: 1 };
    a.send({ type: 'playback', ...body });
    assert.ok(await until(1, () => playbacks.length === 1), log.join('\n'));
    assert.deepEqual(playbacks, [body]);
    a.close();
  });
});

test('inbound: a message whose handling throws is dropped with a log line and the link keeps reading', async () => {
  const playbacks: Record<string, unknown>[] = [];
  let thrown = false;
  const onPlayback = (p: Record<string, unknown>) => {
    if (!thrown && p.speech_id === 'bad') { thrown = true; throw new TypeError('not a list'); }
    if (p.speech_id === 's1') playbacks.push(p);
  };
  await withLink({ onPlayback }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['playback'] });
    a.send({ type: 'playback', speech_id: 'bad', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => playbacks.length === 1), log.join('\n'));
    assert.ok(log.includes('rejected type=playback why=not a list'), log.join('\n'));
    assert.equal(link.hello?.pid, 99);
    a.close();
  });
});

/** Calls the link's sender for an example line; true when it accepted it. */
function sendExample(link: HostLink, m: C3Message, touch: { value: Record<string, boolean> }): boolean | Promise<unknown> {
  const { v: _v, type: _t, req: _r, ...body } = m;
  switch (m.type) {
    case 'surfaces': return link.sendSurfaces(m.seq as number, m.windows as never);
    case 'surface': return link.sendSurface(body as never);
    case 'covered': return link.sendCovered(m.window_id === null ? null : body as never);
    case 'pass_through': return link.sendPassThrough(m.rects as never);
    case 'present': return link.sendPresent(m.token as string, m.side as string, m.phase as string);
    case 'touch_settings':
      touch.value = body as Record<string, boolean>;
      return link.touchSettingsChanged();
    case 'set_render': return link.sendSetRender(body);
    case 'set_pose': return link.sendSetPose(m.id as string | null, m.lock as boolean);
    case 'set_motion_overrides': return link.setMotionOverrides(m.character as string, { chains: m.chains, pools: m.pools, blend_in: m.blend_in } as never);
    case 'play_chain': return link.playChain(m.play_id as string, m.character as string, m.start as string, m.speed as number | undefined);
    case 'capture': return link.capture(m.background as string);
    default: throw new Error(m.type);
  }
}
const OUTBOUND = ['surfaces', 'surface', 'covered', 'pass_through', 'present', 'touch_settings', 'set_render',
  'set_pose', 'set_motion_overrides', 'play_chain', 'capture'];
const withoutReq = (m: C3Message | undefined) => {
  if (m === undefined) return undefined;
  const { req: _r, ...rest } = m;
  return rest;
};

test('outbound: every valid example of the eleven messages goes out as written', async () => {
  const touch = { value: { regions: false, pat: false, pinch: false, greet: false } };
  await withLink({ offers: [...OFFERS, 'stations'], onSurfaceTrack: () => {}, onPoseState: () => {}, touchSettings: () => touch.value as never },
    async (link, log) => {
      const a = await attach(link, { pid: 99, capabilities: ALL_AVATAR });
      const valid = examples('companion-to-avatar', OUTBOUND);
      assert.ok(valid.length >= 33, `${valid.length} examples`);
      for (const { file, m } of valid) {
        const before = a.got.length;
        const sent = sendExample(link, m, touch);
        if (typeof sent === 'boolean') assert.ok(sent, `${file} ${JSON.stringify(m)} ${log.at(-1)}`);
        else sent.catch(() => {});
        assert.ok(await until(1, () => a.got.slice(before).some((g) => g.type === m.type)), `${file} ${m.type}`);
        const out = a.got.slice(before).find((g) => g.type === m.type)!;
        assert.deepEqual(withoutReq(out), withoutReq(m), file);
        if (['set_pose', 'set_motion_overrides', 'play_chain', 'capture'].includes(m.type)) assert.ok(Number.isInteger(out.req), file);
      }
      a.close();
    });
});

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

test('station: each example goes out as written when both sides list stations, its ack the result; else nothing goes out', async () => {
  await withLink({ offers: ['stations'] }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['ack', 'stations'] });
    assert.ok((a.got[0]!.capabilities as string[]).includes('stations'));
    const valid = examples('companion-to-avatar', ['station']);
    assert.ok(valid.length >= 4, `${valid.length} examples`);
    for (const { file, m } of valid) {
      const before = a.got.length;
      const { v: _v, type: _t, req: _r, ...body } = m;
      assert.ok(link.sendStation(body as never), `${file} ${log.at(-1)}`);
      assert.ok(await until(1, () => a.got.slice(before).some((g) => g.type === 'station')), file);
      const out = a.got.slice(before).find((g) => g.type === 'station')!;
      assert.deepEqual(withoutReq(out), withoutReq(m), file);
      assert.ok(Number.isInteger(out.req), file);
    }
    const results: unknown[] = [];
    assert.ok(link.sendStation({ station: 'greet', camera: 'counter' }, (r) => results.push(r)));
    assert.ok(link.sendStation({ station: 'hall', skip: true }, (r) => results.push(r)));
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'station').length === valid.length + 2));
    const [first, second] = a.got.filter((m) => m.type === 'station').slice(-2);
    a.send({ type: 'ack', req: first!.req, ok: true });
    a.send({ type: 'ack', req: second!.req, ok: false, error: 'unknown_station' });
    assert.ok(await until(1, () => results.length === 2));
    assert.deepEqual(results, [{ ok: true }, { ok: false, reason: 'unknown_station' }]);
    a.close();
  });
  for (const [offers, listed] of [[['stations'], ['ack']], [[], ['ack', 'stations']]] as [OfferedCapability[], string[]][]) {
    await withLink({ offers }, async (link) => {
      const a = await attach(link, { pid: 99, capabilities: listed });
      assert.equal((a.got[0]!.capabilities as string[]).includes('stations'), offers.length > 0);
      assert.equal(link.sendStation({ station: 'hall' }), false, `offers ${offers} avatar ${listed}`);
      link.sendPresent('t', 'left', 'open');
      assert.ok(await until(1, () => a.got.some((m) => m.type === 'present')));
      assert.ok(!a.got.some((m) => m.type === 'station'));
      a.close();
    });
  }
});

test('set_render stations: the room camera motion settings go out when both sides list stations; else left out', async () => {
  const motion = { scene_camera_motion: true, scene_camera_motion_amount: 0.5, scene_camera_motion_speed: 0.5, scene_camera_follow: 0.25 };
  await withLink({ offers: ['render_live', 'stations'] }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['ack', 'render_live', 'stations'] });
    assert.ok(link.sendSetRender(liveRenderPayload(motion)));
    assert.ok(link.sendSetRender(stationsPayload({ ...motion, scene_camera_motion: false })));
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'set_render').length === 2));
    const [live, off] = a.got.filter((m) => m.type === 'set_render');
    assert.deepEqual(live!.stations, { motion: true, amount: 0.5, speed: 0.5, follow: 0.25 });
    assert.deepEqual(withoutReq(off!), { v: 1, type: 'set_render', stations: { motion: false, amount: 0.5, speed: 0.5, follow: 0.25 } });
    a.close();
  });
  await withLink({ offers: ['render_live', 'stations'] }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['ack', 'render_live'] });
    assert.equal(link.sendSetRender(stationsPayload(motion)), false);
    assert.ok(link.sendSetRender(liveRenderPayload(motion)));
    assert.ok(await until(1, () => a.got.some((m) => m.type === 'set_render')));
    const sent = a.got.find((m) => m.type === 'set_render')!;
    assert.equal(sent.stations, undefined);
    assert.ok(sent.light !== undefined);
    a.close();
  });
});

const FRAME = { type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 } };
const CAPSULES = { type: 'hit_capsules', space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] };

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

test('avatarBodyBox: her capsules\' box in global points, from window ones through window_frame; never the window without them', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send({ ...FRAME, window_number: 721 });
    assert.ok(await until(1, () => link.avatarFrame !== null));
    assert.equal(link.avatarWindowNumber, 721);
    assert.equal(link.avatarBodyBox, null);
    a.send({ type: 'hit_capsules', space: 'window', capsules: [{ a: [150, 100], b: [150, 300], r: 40 }] });
    assert.ok(await until(1, () => link.avatarBodyBox?.y === 1060), JSON.stringify(link.avatarBodyBox));
    assert.deepEqual(link.avatarBodyBox, { x: 1110, y: 1060, w: 80, h: 280 });
    a.send({ ...CAPSULES, capsules: [{ a: [2150, 2100], b: [2150, 2300], r: 40 }] });
    assert.ok(await until(1, () => link.avatarBodyBox?.y === 2060), JSON.stringify(link.avatarBodyBox));
    assert.deepEqual(link.avatarBodyBox, { x: 2110, y: 2060, w: 80, h: 280 });
    a.send({ ...CAPSULES, capsules: [] });
    assert.ok(await until(1, () => link.avatarBodyBox === null), JSON.stringify(link.avatarBodyBox));
    a.close();
  });
});

test('Right_drag and moving reach their callbacks once both hellos list them; a held right press keeps the hit', async () => {
  const drags: unknown[] = [], moving: boolean[] = [];
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }), onRightDrag: (e) => drags.push(e), onMoving: (on) => moving.push(on) }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['right_drag', 'moving'] });
    assert.deepEqual(a.got[0]!.capabilities, [...BASE, 'pointer', 'right_drag', 'moving']);
    a.send(FRAME);
    a.send(CAPSULES);
    assert.ok(await until(1, () => a.last('cursor')?.hit === true));
    // A move or up with no down before it is dropped.
    a.send({ type: 'right_drag', phase: 'move', x: 1, y: 2 });
    const valid = examples('avatar-to-companion', ['right_drag', 'moving']);
    assert.ok(valid.length >= 6, `${valid.length} examples`);
    for (const { m } of valid) a.send(m);
    assert.ok(await until(1, () => drags.length === 4 && moving.length === 2), `${JSON.stringify(drags)} ${moving}`);
    assert.deepEqual(drags, valid.filter(({ m }) => m.type === 'right_drag').map(({ m }) => ({ phase: m.phase, at: { x: m.x, y: m.y } })));
    assert.deepEqual(moving, [true, false]);
    assert.ok(log.includes('rejected type=right_drag why=no_down'), log.join('\n'));
    // A line without a field the link reads reaches nothing.
    a.send({ type: 'right_drag', phase: 'down', x: 812 });
    a.send({ type: 'moving' });
    a.send({ type: 'moving', moving: true });
    assert.ok(await until(1, () => moving.length === 3));
    assert.equal(link.moving, true);
    assert.equal(drags.length, 4, 'the lines without a field reach nothing');
    assert.ok(log.includes('rejected type=right_drag why=y') && log.includes('rejected type=moving why=moving'), log.join('\n'));
    // The held press keeps the hit where the capsules are not.
    link.setHitExclusions({ above: [{ x: 1100, y: 1150, w: 100, h: 100 }], passThrough: [] });
    assert.ok(await until(1, () => a.last('cursor')?.hit === false));
    a.send({ type: 'right_drag', phase: 'down', x: 1150, y: 1200 });
    assert.ok(await until(1, () => a.last('cursor')?.hit === true), 'held');
    a.send({ type: 'right_drag', phase: 'up', x: 1150, y: 1200 });
    assert.ok(await until(1, () => a.last('cursor')?.hit === false), 'released');
    // The link's end is moving false.
    a.close();
    assert.ok(await until(2, () => moving.length === 4));
    assert.equal(moving.at(-1), false);
    assert.equal(link.moving, false);
  });
  // Without the callbacks the hello lists neither, so she sends neither.
  await withLink({}, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ['right_drag', 'moving'] });
    assert.deepEqual(a.got[0]!.capabilities, BASE);
    a.close();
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

test('drag: an `end` with x and y is onDragRelease at that point, her renderer\'s and this shell\'s pids excluded', async () => {
  const released: { at: { x: number; y: number }; excludedPids: number[] }[] = [];
  await withLink({ onDragRelease: (at, excludedPids) => released.push({ at, excludedPids: [...excludedPids] }) }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: [] });
    a.send({ type: 'drag', phase: 'begin', x: 10, y: 20 });
    a.send({ type: 'drag', phase: 'end' });
    a.send({ type: 'drag', phase: 'end', x: true, y: 5 });
    a.send({ type: 'drag', phase: 'end', x: 640.5, y: 610 });
    assert.ok(await until(1, () => released.length > 0));
    await sleep(100);
    assert.deepEqual(released, [{ at: { x: 640.5, y: 610 }, excludedPids: [99, 4242] }]);
    a.close();
  });
});

test('cursor: cursorMoved and an attach send the next sample though the pointer stood still (cursorMovedPending)', async () => {
  const real = performance.now;
  // A clock that stands still: no keepalive, so only a move, her body near or cursorMovedPending sends a cursor.
  performance.now = () => 5_000_000;
  try {
    await withLink({ cursor: () => ({ x: 5000, y: 5000 }), onSurfaceTrack: () => {} }, async (link) => {
      const a = await attach(link, { pid: 99, capabilities: ['surfaces', 'layering'] });
      const cursors = () => a.got.filter((m) => m.type === 'cursor');
      a.send(FRAME);
      a.send(CAPSULES);
      assert.ok(await until(1, () => cursors().length === 1));
      assert.equal(cursors()[0]!.inside, false);
      a.send({ ...FRAME, frame: { x: 4900, y: 4900, w: 300, h: 400 } });
      await sleep(150);
      assert.equal(cursors().length, 1, 'the frame alone sends nothing');
      link.cursorMoved();
      assert.ok(await until(1, () => cursors().length === 2));
      assert.deepEqual(cursors()[1], { v: 1, type: 'cursor', x: 100, y: 100, inside: true, hit: false });
      await sleep(100);
      assert.equal(cursors().length, 2, 'once');
      a.send(FRAME);
      await sleep(100);
      assert.equal(cursors().length, 2);
      a.send({ type: 'attach', track_id: null });
      assert.ok(await until(1, () => cursors().length === 3));
      assert.equal(cursors()[2]!.inside, false);
      a.close();
    });
  } finally {
    performance.now = real;
  }
});

test('camera: sendCameraLive merges samples within 1/30 s and a set_render camera drops the waiting one; sendCloseup', async () => {
  await withLink({ offers: OFFERS }, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ALL_AVATAR });
    const renders = () => a.got.filter((m) => m.type === 'set_render');
    for (const zoom of [2.2, 2.3, 2.4, 2.5, 2.6]) assert.ok(link.sendCameraLive(-135, 8, zoom));
    assert.ok(await until(1, () => renders().length === 2));
    await sleep(100);
    assert.equal(renders().length, 2);
    // A live camera sample carries no `req`.
    assert.ok(a.raw.includes('{"v":1,"type":"set_render","camera":{"yaw":-135,"pitch":8,"zoom":2.2,"live":true}}'), a.raw.join('\n'));
    assert.deepEqual(renders()[1], { v: 1, type: 'set_render', camera: { yaw: -135, pitch: 8, zoom: 2.6, live: true } });
    assert.ok(link.sendCameraLive(10, 0, 1));
    assert.ok(link.sendCameraLive(20, 0, 1));
    assert.ok(link.sendSetRender({ camera: { yaw: 0, pitch: 0 } }));
    await sleep(150);
    assert.deepEqual(renders().slice(2).map((m) => m.camera), [{ yaw: 10, pitch: 0, zoom: 1, live: true }, { yaw: 0, pitch: 0 }]);

    assert.ok(link.sendCloseup(true));
    assert.ok(await until(1, () => renders().length === 5));
    const sent = renders().slice(4).map(({ req, ...m }) => {
      assert.ok(Number.isInteger(req));
      return m;
    });
    assert.deepEqual(sent, [{ v: 1, type: 'set_render', camera: { closeup: true } }]);
    a.close();

    const b = await attach(link, { pid: 100, capabilities: ['ack', 'render_live'] });
    assert.equal(link.sendCameraLive(0, 0, 1), false, 'camera_free');
    assert.equal(link.sendCloseup(true), false, 'camera_free');
    b.close();

    // 半身's framing only to an avatar that lists camera_bust; its distance and fov, and its box's head, size, rise and edge, only
    // to one that lists camera_lens.
    const lens = { distance: 1.5, fov: 40, head: 0.5, size: 1.4, rise: 0.25 };
    for (const [pid, without, live, set] of [[101, '', lens, { framing: 'bust', ...lens }], [102, 'camera_bust', lens, lens],
      [103, 'camera_lens', {}, { framing: 'bust' }]] as const) {
      const c = await attach(link, { pid, capabilities: ALL_AVATAR.filter((x) => x !== without) });
      const cameras = () => c.got.filter((m) => m.type === 'set_render').map((m) => m.camera);
      assert.ok(link.sendCameraLive(0, 25, undefined, lens));
      assert.ok(link.sendSetRender({ camera: { pitch: -30, framing: 'bust', ...lens } }));
      assert.ok(await until(1, () => cameras().length === 2));
      assert.deepEqual(cameras(), [{ yaw: 0, pitch: 25, live: true, ...live }, { pitch: -30, ...set }], String(pid));
      // A camera group with nothing she takes is not sent.
      assert.equal(link.sendSetRender({ camera: { rise: 0.1, edge: 'fade' } }), without !== 'camera_lens', String(pid));
      c.close();
    }
  });
  await withLink({}, async (link) => {
    const a = await attach(link, { pid: 99, capabilities: ALL_AVATAR });
    assert.equal(link.sendCameraLive(0, 0, 1), false, 'this link does not list render_live');
    assert.equal(link.sendCloseup(false), false);
    a.close();
  });
});

test('action_played with chain is dropped when she does not list play_chain', async () => {
  await withLink({}, async (link, log) => {
    const played: unknown[] = [];
    link.on((e) => {
      if (e.kind === 'message' && e.message.type === 'action_played') played.push(e.message.play_id);
    });
    const chain = { type: 'action_played', play_id: 'pc-1', id: 'start_clip', phase: 'started', reason: null, chain: 'start_clip' };
    const a = await attach(link, { pid: 99, capabilities: ['actions'] });
    a.send(chain);
    a.send({ ...chain, play_id: 'p-2', chain: undefined });
    assert.ok(await until(1, () => played.includes('p-2')));
    assert.deepEqual(played, ['p-2']);
    assert.ok(log.includes('rejected type=action_played why=capability'), log.join('\n'));
    a.close();
    const b = await attach(link, { pid: 100, capabilities: ['actions', 'play_chain'] });
    b.send(chain);
    assert.ok(await until(1, () => played.includes('pc-1')));
    b.close();
  });
});

test('set_presentation: the inputs go out as given with the req and character', async () => {
  await withLink({ onPresentationState: () => {} }, async (link, log) => {
    const a = await attach(link, { pid: 99, capabilities: ['presentation'] });
    const valid: Record<string, unknown>[] = [
      { weather: { condition: 'rain', intensity: 0.5, wetness: 0.2, snow: 0 }, valid_for_seconds: 900 },
      { weather: { condition: 'clear', intensity: 0 } },
      { expression: { pose: 'smile', weight: 1 }, valid_for_seconds: 1 },
      { expression: { pose: null } },
      { face_effect: { index: 3, blend: 0.5 }, valid_for_seconds: 3600 },
      { facial_animation: { id: null } },
      { facial_animation: { id: 'blink', rate: 0.5, weight: 0 } },
      { weather: { condition: 'snow', intensity: 1 }, expression: { pose: 'x'.repeat(256), weight: 0 }, face_effect: { index: 0, blend: 1 },
        facial_animation: { id: 'x'.repeat(64), rate: 2, weight: 1 } },
    ];
    for (const [i, input] of valid.entries()) {
      assert.ok(link.sendSetPresentation(i, 'aster', input), `${JSON.stringify(input)} ${log.at(-1)}`);
      assert.ok(await until(1, () => a.last('set_presentation')?.req === i));
      assert.deepEqual(a.last('set_presentation'), { ...input, v: 1, type: 'set_presentation', req: i, character: 'aster' });
    }
    assert.equal(link.sendSetPresentation(-1, 'aster', { expression: { pose: null } }), false);
    assert.equal(link.sendSetPresentation(51, '', { expression: { pose: null } }), false);
    assert.ok(link.sendSetPresentation(52, 'aster', { expression: { pose: null } }));
    assert.ok(await until(1, () => a.last('set_presentation')?.req === 52));
    a.close();
  });
});
