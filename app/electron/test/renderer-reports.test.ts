// What the renderer link reports to agentd (src/main/renderer/reports.ts), against a fake
// agentd that records each request;
// the last test runs the options through a real HostLink and a fake renderer.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { A2c } from '../src/common/c3.generated.ts';
import { storedSwitches } from '../src/common/looks.ts';
import { CAMERA_OFFERS } from '../src/main/camera/shell.ts';
import { CAPTURE_OFFERS, MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { type ReportPorts, rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const UNIX_LINK = process.platform === 'win32' ? "the fake avatar connects to the link's Unix socket, macOS's C3 transport" : false;

type Call = [string, string, unknown];

function setup(f: { status?: (method: string, path: string) => number; running?: boolean; settings?: Record<string, unknown>;
  body?: (path: string) => unknown; } = {}) {
  const calls: Call[] = [], strokes: string[] = [], waits: number[] = [], delivered: number[] = [], logs: string[] = [];
  const state = { running: f.running ?? true, settings: f.settings ?? {}, dock: false };
  const ports: ReportPorts = {
    agentd: { request: async (method, path, json) => {
      calls.push([method, path, json]);
      const status = f.status?.(method, path) ?? 200;
      if (status < 0) throw new Error('agentd is unreachable');
      const body = f.body?.(path);
      return { status, body: Buffer.from(JSON.stringify(body === undefined ? {} : body)) };
    } },
    agentdRunning: () => state.running,
    settings: () => state.settings,
    dockOpen: () => state.dock,
    log: (line) => logs.push(line),
    companionLog: () => {},
    stroke: (token) => strokes.push(token),
    // Through the event loop: a wait that never ends must not hold the test's timers.
    wait: (ms) => { waits.push(ms); return new Promise((r) => setImmediate(r)); },
    capabilitiesDelivered: () => { delivered.push(calls.length); },
  };
  return { reports: rendererReports(ports), calls, strokes, waits, state, delivered, logs };
}
const ACTIONS: A2c['actions'] = { v: 1, type: 'actions', character: 'aster', actions: [], switches: {} };
const actions = (capabilities: Record<string, string | null>, extra: Partial<A2c['actions']> = {}) =>
  ({ kind: 'message' as const, message: { ...ACTIONS, behavior_capabilities: capabilities, ...extra } });

test('each utterance\'s playback for the bubble: started plays, ended ends, interrupted or failed stops; a receipt without utterance_id goes by its speech', () => {
  let changed = 0;
  const reports = rendererReports({ agentd: { request: async () => ({ status: 200, body: Buffer.from('{}') }) }, agentdRunning: () => true, settings: () => ({}),
    log: () => {}, companionLog: () => {}, stroke: () => {}, playbackChanged: () => { changed += 1; } });
  const clause = (speech: string, state: A2c['playback']['state'], extra: Partial<A2c['playback']> = {}) =>
    reports.options.onPlayback({ speech_id: speech, clause_id: `u1.c${speech}`, state, sample: 0, rate: 48000, ...extra });
  assert.deepEqual(reports.playback(), {});
  clause('0', 'started', { utterance_id: 'u1' });
  assert.deepEqual(reports.playback(), { u1: 'playing' });
  clause('0', 'buffering', { utterance_id: 'u1' });
  assert.equal(changed, 1);
  clause('0', 'ended', { utterance_id: 'u1' });
  assert.deepEqual(reports.playback(), { u1: 'ended' });
  clause('1', 'started', { utterance_id: 'u1' });
  assert.deepEqual(reports.playback(), { u1: 'playing' });
  // The link's connection_lost receipt has no utterance_id.
  clause('1', 'interrupted', { reason: 'connection_lost' });
  assert.deepEqual(reports.playback(), { u1: 'stopped' });
  clause('2', 'started', { utterance_id: 'u2' });
  clause('2', 'failed', { utterance_id: 'u2', reason: 'device' });
  clause('9', 'started');
  assert.deepEqual(reports.playback(), { u1: 'stopped', u2: 'stopped' });
  assert.equal(changed, 6);
});

test('a 409 wait ends with the link it belongs to, or a newer table; the next renderer\'s table goes out', async () => {
  let answer = 409;
  const { reports, calls, delivered } = setup({ status: (_m, path) => (path === '/behavior/capabilities' ? answer : 200) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/capabilities');
  try {
    reports.linkEvent(actions({ short_walk: null }));
    assert.ok(await until(1, () => puts().length > 30));
    reports.linkEvent({ kind: 'lost', reason: 'eof' });
    await sleep(20);
    const ended = puts().length;
    await sleep(50);
    assert.equal(puts().length, ended, 'no more PUTs for the lost link');
    reports.linkEvent(actions({ short_walk: '走不了' }));
    assert.ok(await until(1, () => puts().length > ended + 5));
    reports.linkEvent(actions({ short_walk: null }));
    answer = 200;
    assert.ok(await until(1, () => delivered.length === 1));
    await sleep(50);
    assert.deepEqual(puts().at(-1)![2], { character_id: 'aster', capabilities: { short_walk: null } });
    assert.equal(delivered.length, 1);
  } finally {
    // A failed assertion must not leave the wait spinning.
    answer = 200;
  }
});

test('hiding and showing go to PUT /avatar/visibility in order while agentd runs, and again when it starts', async () => {
  const { reports, calls, state } = setup({ status: (method) => (method === 'PUT' ? 500 : 200), running: false });
  reports.visibility(true, 'user');
  await sleep(50);
  assert.deepEqual(calls, []);
  state.running = true;
  reports.agentdReady();
  reports.visibility(false, 'fullscreen_exit');
  const visibility = () => calls.filter((c) => c[1] === '/avatar/visibility');
  assert.ok(await until(1, () => visibility().length === 2));
  assert.deepEqual(visibility(), [['PUT', '/avatar/visibility', { visible: false, reason: 'user' }],
    ['PUT', '/avatar/visibility', { visible: true, reason: 'fullscreen_exit' }]]);
});

test('through the link: hello lists touch and sends the switches, and each message reaches agentd', { skip: UNIX_LINK }, async () => {
  const { reports, calls, state, strokes } = setup({ settings: { head_pat: false } });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, ...reports.options });
  link.on(reports.linkEvent);
  await link.start();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['touch', 'actions', 'playback'] });
    assert.ok(await until(2, () => a.types().includes('touch_settings')), `${a.types()}`);
    assert.ok((a.got[0]!.capabilities as string[]).includes('touch'));
    assert.deepEqual(a.last('touch_settings'), { v: 1, type: 'touch_settings', regions: true, pat: false, pinch: false, greet: true });
    // Saving the settings sends them again.
    state.settings = {};
    assert.ok(link.touchSettingsChanged());
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'touch_settings').length === 2));
    assert.equal(a.last('touch_settings')!.pat, true);
    a.send({ type: 'speech_cancelled', speech_id: 's1', reason: 'playback_failed' });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    a.send({ ...ACTIONS, behavior_capabilities: { short_walk: null } });
    a.send({ type: 'motion.stroke', token: 'present-7f3a', clip: 'A_snap_start' });
    const forwarded = () => calls.filter((c) => c[1] !== '/behavior/motion_prefs');
    assert.ok(await until(1, () => forwarded().length === 3 && strokes.length === 1), JSON.stringify(calls));
    assert.deepEqual(forwarded().map((c) => `${c[0]} ${c[1]}`).sort(), ['POST /speech/cancel', 'POST /speech/playback', 'PUT /behavior/capabilities']);
    assert.deepEqual(calls.find((c) => c[1] === '/speech/cancel')![2], { reason: 'error', speech_id: 's1' });
    // A dropped link ends the open speech as connection_lost.
    a.socket.destroy();
    assert.ok(await until(1, () => forwarded().length === 4));
    assert.deepEqual(forwarded()[3]![2], { speech_id: 's1', clause_id: 'c0', state: 'interrupted', reason: 'connection_lost', sample: 0, rate: 48000 });
  } finally {
    a.socket.destroy();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const PREFS = {
  action_switches: { aster: { wave: false } },
  motion_overrides: { aster: { chains: { wave: false }, pools: {}, blend_in: { nod: 0.5 }, notes: { wave: '不要挥手' } } },
  framing: 'bust',
};
const NO_OVERRIDES = { chains: {}, pools: {}, blend_in: {} };
const prefs = (switches: Record<string, boolean>,
  overrides: unknown = { chains: { wave: false }, pools: {}, blend_in: { nod: 0.5 } }) =>
  ({ character_id: 'aster', action_switches: switches, motion_overrides: overrides });

test('a character_changed wait ends with the link; the next agentd run puts nothing until a renderer names her again', async () => {
  let error = 'character_changed';
  const { reports, calls } = setup({ settings: structuredClone(PREFS),
    status: (_m, path) => (path === '/behavior/motion_prefs' ? (error === 'character_changed' ? 409 : 200) : 200),
    body: (path) => (path === '/behavior/motion_prefs' ? { error } : undefined) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs');
  try {
    reports.linkEvent({ kind: 'message', message: { ...ACTIONS } });
    assert.ok(await until(1, () => puts().length > 30));
    reports.linkEvent({ kind: 'lost', reason: 'eof' });
    await sleep(20);
    const ended = puts().length;
    await sleep(50);
    assert.equal(puts().length, ended, 'no more PUTs for the lost link');
    reports.agentdReady();
    await sleep(50);
    assert.equal(puts().length, ended, 'no renderer, no character to put');
    error = 'none';
    reports.linkEvent({ kind: 'message', message: { ...ACTIONS } });
    assert.ok(await until(1, () => puts().length === ended + 1));
  } finally {
    error = 'no_motion';
  }
});

test('through the link: each set_action_switches and set_motion_overrides also reaches agentd', { skip: UNIX_LINK }, async () => {
  const { reports, calls, state } = setup({ settings: structuredClone(PREFS) });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, offers: [...MOTION_OFFERS, ...CAPTURE_OFFERS, ...CAMERA_OFFERS],
    remembered: { hiddenLayers: () => null, modSettings: () => ({}), switches: (c) => storedSwitches(state.settings, c) }, ...reports.options });
  await link.start();
  const a = new FakeAvatar(link);
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs').map((c) => c[2]);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster',
      capabilities: ['actions', 'ack', 'render_live', 'motion_overrides', 'camera_bust'] });
    assert.ok(await until(2, () => link.hello !== null));
    // Her list differs from the stored table: the link sends it, and agentd gets it too.
    a.send({ ...ACTIONS });
    assert.ok(await until(1, () => a.types().includes('set_action_switches') && puts().length === 1), JSON.stringify(calls));
    assert.deepEqual(puts(), [prefs({ wave: false })]);
    state.settings = { ...PREFS, action_switches: { aster: { wave: true } } };
    link.saveSwitches('aster', { wave: true }).catch(() => {});
    assert.ok(await until(1, () => puts().length === 2));
    assert.deepEqual(puts()[1], prefs({ wave: true }));
    state.settings = { ...state.settings, motion_overrides: {} };
    link.setMotionOverrides('aster', NO_OVERRIDES).catch(() => {});
    assert.ok(await until(1, () => a.types().includes('set_motion_overrides') && puts().length === 3));
    assert.deepEqual(puts()[2], prefs({ wave: true }, NO_OVERRIDES));
    // Framing reaches agentd through /behavior/switches, so a set_render is not one of them.
    assert.ok(link.sendSetRender({ camera: { framing: 'full' } }));
    await sleep(50);
    assert.equal(puts().length, 3);
  } finally {
    a.socket.destroy();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a PUT still in flight when the link is lost does not count for the next renderer: its same table is put again', async () => {
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const puts: unknown[] = [];
  const reports = rendererReports({ agentd: { request: async (_m, path, json) => {
    if (path === '/behavior/capabilities') {
      puts.push(json);
      if (puts.length === 1) await held;
    }
    return { status: 200, body: Buffer.from('{}') };
  } }, agentdRunning: () => true, settings: () => ({}), log: () => {}, companionLog: () => {}, stroke: () => {}, wait: async () => {} });
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => puts.length === 1));
  reports.linkEvent({ kind: 'lost', reason: 'eof' });
  reports.linkEvent(actions({ short_walk: null }));
  release();
  assert.ok(await until(1, () => puts.length === 2), `puts=${puts.length}`);
});
