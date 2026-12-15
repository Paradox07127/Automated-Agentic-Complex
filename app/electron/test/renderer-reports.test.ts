// What the renderer link reports to agentd (src/main/renderer/reports.ts), against a fake
// agentd that records each request;
// the last test runs the options through a real HostLink and a fake renderer.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { storedSwitches } from '../src/common/looks.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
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
const ACTIONS = { v: 1, type: 'actions', character: 'aster', actions: [], switches: {} } as const;
const actions = (capabilities: unknown, extra: Record<string, unknown> = {}) =>
  ({ kind: 'message' as const, message: { ...ACTIONS, behavior_capabilities: capabilities, ...extra } });

test('speech_cancelled goes to POST /speech/cancel with its reason', async () => {
  const { reports, calls } = setup({ status: () => 503 });
  reports.options.onSpeechCancelled('s1', 'client_cancel');
  assert.ok(await until(1, () => calls.length === 1));
  assert.deepEqual(calls, [['POST', '/speech/cancel', { reason: 'client_cancel', speech_id: 's1' }]]);
});

test('each playback goes to POST /speech/playback as given', async () => {
  const { reports, calls } = setup({ status: (_m, path) => (path === '/speech/playback' && calls.length > 1 ? 0 : 200) });
  const started = { speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000, utterance_id: 'u1' };
  reports.options.onPlayback(started);
  reports.options.onPlayback({ ...started, state: 'ended' });
  assert.ok(await until(1, () => calls.length === 2));
  assert.deepEqual(calls.map((c) => c[2]), [started, { ...started, state: 'ended' }]);
});

test('each utterance\'s playback for the bubble: started plays, ended ends, interrupted or failed stops; a receipt without utterance_id goes by its speech', () => {
  let changed = 0;
  const reports = rendererReports({ agentd: { request: async () => ({ status: 200, body: Buffer.from('{}') }) }, agentdRunning: () => true, settings: () => ({}),
    log: () => {}, companionLog: () => {}, stroke: () => {}, playbackChanged: () => { changed += 1; } });
  const clause = (speech: string, state: string, extra: Record<string, unknown> = {}) =>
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

test('a list\'s behavior capabilities go to PUT /behavior/capabilities once per agentd run, again when they change', async () => {
  const { reports, calls } = setup();
  const capabilities = () => calls.filter((c) => c[1] === '/behavior/capabilities');
  const put = (caps: unknown) => ['PUT', '/behavior/capabilities', { character_id: 'aster', capabilities: caps }];
  reports.linkEvent(actions({ short_walk: null, 'sit@window': '没有坐姿' }));
  assert.ok(await until(1, () => capabilities().length === 1));
  assert.deepEqual(capabilities()[0], put({ short_walk: null, 'sit@window': '没有坐姿' }));
  // The same table again, a list with an error or without the field: nothing.
  reports.linkEvent(actions({ 'sit@window': '没有坐姿', short_walk: null }));
  reports.linkEvent(actions({ short_walk: null }, { error: 'not_ready' }));
  reports.linkEvent({ kind: 'message', message: { ...ACTIONS } });
  reports.linkEvent({ kind: 'message', message: { v: 1, type: 'stats', fps: 60, frame_ms_p95: null, gpu_ms: null, gpu_load: null } });
  await sleep(50);
  assert.equal(capabilities().length, 1);
  // AgentdReadyPlan `.relayCapabilities`: a new run needs them again.
  reports.agentdReady();
  assert.ok(await until(1, () => calls.filter((c) => c[1] === '/behavior/capabilities').length === 2));
  reports.linkEvent(actions({ short_walk: '走不了' }));
  assert.ok(await until(1, () => calls.filter((c) => c[1] === '/behavior/capabilities').length === 3));
  assert.deepEqual(calls.filter((c) => c[1] === '/behavior/capabilities').at(-1), put({ short_walk: '走不了' }));
});

test('a renderer whose hello lists dispatch_unit has it in the table agentd gets; the next renderer without it does not', async () => {
  const { reports, calls } = setup();
  const tables = () => calls.filter((c) => c[1] === '/behavior/capabilities').map((c) => (c[2] as { capabilities: unknown }).capabilities);
  reports.agentdReady();
  reports.linkEvent({ kind: 'hello', hello: { capabilities: ['behavior_receipt', 'dispatch_unit'] } as never });
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => tables().length === 1));
  assert.deepEqual(tables()[0], { short_walk: null, dispatch_unit: null });
  reports.linkEvent({ kind: 'lost' } as never);
  reports.linkEvent({ kind: 'hello', hello: { capabilities: ['behavior_receipt'] } as never });
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => tables().length === 2));
  assert.deepEqual(tables()[1], { short_walk: null });
});

test('a 409 is tried again from 250 ms, doubling to 5 s, until it is delivered; one line when it starts waiting, one when it is through', async () => {
  const { reports, calls, waits, delivered, logs } = setup({ status: (_m, path) => (path === '/behavior/capabilities' ? (puts() <= 20 ? 409 : 204) : 200) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/capabilities').length;
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(2, () => delivered.length === 1), `puts=${puts()}`);
  assert.equal(puts(), 21);
  assert.deepEqual(waits, [250, 500, 1000, 2000, 4000, ...Array(15).fill(5000)]);
  assert.deepEqual(logs.filter((l) => l.startsWith('capabilities')), ['capabilities aster: agentd answers 409, trying again until it takes them',
    'capabilities aster: delivered after 21 tries']);
});

test('an unreachable agentd delivers nothing until the next run; a delivered table is not put again in the same run', async () => {
  let answer = -1;
  const { reports, calls, waits } = setup({ status: (_m, path) => (path === '/behavior/capabilities' ? answer : 200) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/capabilities').length;
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => puts() === 1));
  await sleep(50);
  assert.equal(puts(), 1);
  answer = 200;
  reports.agentdReady();
  assert.ok(await until(1, () => puts() === 2));
  reports.agentdReady();
  assert.ok(await until(1, () => puts() === 3));
  // Delivered in this run: the same table again sends nothing.
  reports.linkEvent(actions({ short_walk: null }));
  await sleep(50);
  assert.equal(puts(), 3);
  assert.equal(waits.length, 0);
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

test('before any hide or show, agentd hears she is visible with no reason', async () => {
  const { reports, calls } = setup();
  reports.agentdReady();
  assert.ok(await until(1, () => calls.length > 0));
  assert.deepEqual(calls[0], ['PUT', '/avatar/visibility', { visible: true, reason: null }]);
});

test('each agentd run gets PUT /behavior/switches and /character/state/switch from config.json after the visibility', async () => {
  const got: [string, string, string, unknown][] = [], answers: Record<string, number> = {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push([req.method!, req.url!, req.headers.authorization!, JSON.parse(Buffer.concat(chunks).toString('utf8'))]);
      res.writeHead(answers[req.url!] ?? 200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = mkdtempSync(join(tmpdir(), 'ready-')), runtime = join(dir, 'ui-runtime.json');
  writeFileSync(runtime, JSON.stringify({ base_url: base, ui_token: 'token-1' }));
  let settings: Record<string, unknown> | null = { framing: 'bust', sit_on_windows: false, state_affects_behavior: false };
  const read = () => {
    if (settings === null) throw new Error('config.json is not an object');
    return settings;
  };
  const reports = rendererReports({ agentd: new AgentdClient(runtime), agentdRunning: () => true, settings: read,
    log: () => {}, companionLog: () => {}, stroke: () => {} });
  try {
    reports.agentdReady();
    assert.ok(await until(2, () => got.length === 3), JSON.stringify(got));
    assert.deepEqual(got, [
      ['PUT', '/avatar/visibility', 'Bearer token-1', { visible: true, reason: null }],
      ['PUT', '/behavior/switches', 'Bearer token-1',
        { stay_in_place: true, sit_window_top: false, hold_window_edge: true, bust_framing: true }],
      ['PUT', '/character/state/switch', 'Bearer token-1', { affects_behavior: false }],
    ]);
    // agentd started again with a new token and forgot both; config.json changed meanwhile.
    writeFileSync(runtime, JSON.stringify({ base_url: base, ui_token: 'token-2' }));
    settings = {};
    Object.assign(answers, { '/behavior/switches': 503, '/character/state/switch': 422 });
    reports.agentdReady();
    assert.ok(await until(2, () => got.length === 6), JSON.stringify(got));
    assert.deepEqual(got.slice(4), [
      ['PUT', '/behavior/switches', 'Bearer token-2', { stay_in_place: false, sit_window_top: true, hold_window_edge: true }],
      ['PUT', '/character/state/switch', 'Bearer token-2', { affects_behavior: true }],
    ]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('her hover buttons opening or closing put config.json\'s switches again, with hold_free_walks while they are open', async () => {
  const { reports, calls, state } = setup({ settings: { framing: 'bust', sit_on_windows: false } });
  const switches = { stay_in_place: true, sit_window_top: false, hold_window_edge: true, bust_framing: true };
  state.dock = true;
  reports.dockChanged();
  assert.ok(await until(1, () => calls.length === 1));
  state.dock = false;
  reports.dockChanged();
  assert.ok(await until(1, () => calls.length === 2));
  assert.deepEqual(calls, [['PUT', '/behavior/switches', { ...switches, hold_free_walks: true }], ['PUT', '/behavior/switches', switches]]);
  // Nothing goes out while agentd is not running; its next run gets the buttons as they are then.
  state.running = false;
  state.dock = true;
  reports.dockChanged();
  await sleep(50);
  assert.equal(calls.length, 2);
  state.running = true;
  reports.agentdReady();
  assert.ok(await until(1, () => calls.some((c) => c[1] === '/character/state/switch')));
  assert.deepEqual(calls.filter((c) => c[1] === '/behavior/switches').slice(2), [['PUT', '/behavior/switches', { ...switches, hold_free_walks: true }]]);
});

test('touch switches from config.json as saved now; a stroke goes to the stack', () => {
  const { reports, state, strokes } = setup({ settings: { cheek_pinch: true } });
  assert.deepEqual(reports.options.touchSettings(), { regions: true, pat: true, pinch: true, greet: true });
  state.settings = { touch_regions: false };
  assert.deepEqual(reports.options.touchSettings(), { regions: false, pat: true, pinch: false, greet: true });
  reports.options.onMotionStroke('present-7f3a');
  assert.deepEqual(strokes, ['present-7f3a']);
});

test('through the link: hello lists touch and sends the switches, and each message reaches agentd', { skip: UNIX_LINK }, async () => {
  const { reports, calls, state, strokes } = setup({ settings: { head_pat: false } });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { version: 't' },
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
const ADJUSTED = { action_switches: { switches: { wave: true }, adjusted: [{ id: 'wave', reason: 'required' }] },
  motion_overrides: { applied: { chains: 1, pools: 0, blend_in: 1 }, adjusted: [] } };

test('her motion settings go to PUT /behavior/motion_prefs once per agentd run and character, again when they change', async () => {
  const { reports, calls, state } = setup({ settings: structuredClone(PREFS),
    body: (path) => (path === '/behavior/motion_prefs' ? ADJUSTED : undefined) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs');
  // No character yet, or a list with an error: nothing.
  reports.agentdReady();
  reports.linkEvent({ kind: 'message', message: { ...ACTIONS, error: 'not_ready' } });
  await sleep(50);
  assert.deepEqual(puts(), []);
  reports.linkEvent({ kind: 'message', message: { ...ACTIONS } });
  assert.ok(await until(1, () => puts().length === 1));
  assert.deepEqual(puts()[0], ['PUT', '/behavior/motion_prefs', prefs({ wave: false })]);
  // The link sent the same settings to her: agentd has them.
  reports.options.onMotionSettings('aster');
  await sleep(50);
  assert.equal(puts().length, 1);
  // Saved ones go with the link's message.
  state.settings = { ...PREFS, action_switches: { aster: { wave: true } }, stay_mode: 'roam' };
  reports.options.onMotionSettings('aster');
  assert.ok(await until(1, () => puts().length === 2));
  assert.deepEqual(puts()[1]![2], prefs({ wave: true }));
  // agentd started again and forgot them.
  reports.agentdReady();
  assert.ok(await until(1, () => puts().length === 3));
  assert.deepEqual(puts()[2]![2], prefs({ wave: true }));
  // Another character, with nothing stored.
  reports.linkEvent({ kind: 'message', message: { ...ACTIONS, character: 'birch' } });
  assert.ok(await until(1, () => puts().length === 4));
  assert.deepEqual(puts()[3]![2], { character_id: 'birch', action_switches: {}, motion_overrides: NO_OVERRIDES });
});

test('an empty 200 to PUT /behavior/motion_prefs is not a delivery: the same settings are sent again', async () => {
  const calls: string[] = [];
  const reports = rendererReports({ agentd: { request: async (_m, path) => { calls.push(path); return { status: 200, body: Buffer.alloc(0) }; } },
    agentdRunning: () => true, settings: () => structuredClone(PREFS), log: () => {}, companionLog: () => {}, stroke: () => {},
    wait: async () => {} });
  reports.options.onMotionSettings('aster');
  assert.ok(await until(1, () => calls.length === 1));
  await sleep(50);
  reports.options.onMotionSettings('aster');
  assert.ok(await until(1, () => calls.length === 2));
  assert.deepEqual(calls, ['/behavior/motion_prefs', '/behavior/motion_prefs']);
});

test('a 409 character_changed is tried again from 250 ms, doubling to 5 s, until it goes through; no_motion is not', async () => {
  const { reports, calls, waits, logs } = setup({ settings: structuredClone(PREFS),
    status: (_m, path) => (path === '/behavior/motion_prefs' ? (puts() <= 20 ? 409 : 200) : 200),
    body: (path) => (path === '/behavior/motion_prefs' ? (puts() <= 20 ? { error: 'character_changed' } : {}) : undefined) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs').length;
  reports.options.onMotionSettings('aster');
  assert.ok(await until(2, () => puts() === 21), `puts=${puts()}`);
  await sleep(50);
  assert.equal(puts(), 21);
  assert.deepEqual(waits, [250, 500, 1000, 2000, 4000, ...Array(15).fill(5000)]);
  assert.deepEqual(logs.filter((l) => l.startsWith('motion_prefs aster: agentd') || l.includes('went through')),
    ['motion_prefs aster: agentd is switching character, trying again until it takes them', 'motion_prefs aster: went through after 21 tries']);
});

test('a character_changed wait ends with agentd, a newer body, or another answer', async () => {
  let error = 'character_changed';
  const { reports, calls, state } = setup({ settings: structuredClone(PREFS),
    status: (_m, path) => (path === '/behavior/motion_prefs' ? 409 : 200),
    body: (path) => (path === '/behavior/motion_prefs' ? { error } : undefined) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs');
  try {
    reports.options.onMotionSettings('aster');
    assert.ok(await until(1, () => puts().length > 30));
    state.running = false;
    await sleep(20);
    const ended = puts().length;
    await sleep(50);
    assert.equal(puts().length, ended, 'no more PUTs once agentd is not running');
    state.running = true;
    reports.agentdReady();
    assert.ok(await until(1, () => puts().length > ended + 5));
    state.settings = { ...structuredClone(PREFS), action_switches: { aster: { wave: true } } };
    reports.options.onMotionSettings('aster');
    assert.ok(await until(1, () => (puts().at(-1)![2] as { action_switches: Record<string, boolean> }).action_switches.wave === true));
    error = 'no_motion';
    await sleep(50);
    const last = puts().length;
    await sleep(50);
    assert.equal(puts().length, last, 'another answer ends it');
  } finally {
    error = 'no_motion';
  }
});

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

test('motion settings wait for agentd to run; its run gets the latest ones', async () => {
  const { reports, calls, state } = setup({ settings: structuredClone(PREFS), running: false });
  const puts = () => calls.filter((c) => c[1] === '/behavior/motion_prefs');
  reports.options.onMotionSettings('aster');
  state.settings = { ...PREFS, action_switches: { aster: { wave: true } } };
  reports.options.onMotionSettings('aster');
  await sleep(50);
  assert.deepEqual(puts(), []);
  state.running = true;
  reports.agentdReady();
  assert.ok(await until(1, () => puts().length === 1));
  await sleep(50);
  assert.deepEqual(puts().map((c) => c[2]), [prefs({ wave: true })]);
});

test('through the link: each set_action_switches and set_motion_overrides also reaches agentd', { skip: UNIX_LINK }, async () => {
  const { reports, calls, state } = setup({ settings: structuredClone(PREFS) });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { version: 't' },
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

test('capabilitiesDelivered follows each 2xx PUT /behavior/capabilities, not a 409 or a failure', async () => {
  const { reports, calls, delivered } = setup({ status: (_m, path) => (path !== '/behavior/capabilities' ? 200 : puts() <= 12 ? 409 : puts() === 13 ? -1 : 200) });
  const puts = () => calls.filter((c) => c[1] === '/behavior/capabilities').length;
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => puts() === 13));
  await sleep(20);
  assert.deepEqual(delivered, []);
  reports.linkEvent(actions({ short_walk: '走不了' }));
  assert.ok(await until(1, () => delivered.length === 1));
  // It follows the 14th PUT, the first that answered 2xx.
  assert.equal(calls.slice(0, delivered[0]).filter((c) => c[1] === '/behavior/capabilities').length, 14);
});

test('a renderer that connects after the link was lost puts its capabilities again, the same table too; none while it is gone', async () => {
  const { reports, calls, delivered } = setup();
  const puts = () => calls.filter((c) => c[1] === '/behavior/capabilities').length;
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => delivered.length === 1));
  reports.linkEvent({ kind: 'lost', reason: 'eof' });
  reports.agentdReady();
  await sleep(50);
  assert.equal(puts(), 1);
  reports.linkEvent(actions({ short_walk: null }));
  assert.ok(await until(1, () => delivered.length === 2));
  assert.equal(puts(), 2);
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
