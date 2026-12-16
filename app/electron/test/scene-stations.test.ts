// The room scene's report to agentd (src/main/commands/stations.ts) after a launch with a room package, and agentd's
// `/feed` `station` events sent to the renderer as the link allows, each answered with one receipt.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { feedStation, sceneReport, sceneReporter, stationCommands } from '../src/main/commands/stations.ts';
import { loadConfig } from '../src/main/config.ts';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { RendererSupervisor } from '../src/main/renderer/supervisor.ts';
import { until } from './wait.ts';

const STATIONS = { schema: 'endfield-room-stations/v1', default: 'counter', stations: [
  { id: 'counter', slot: 's0', her: { position: [0, 0, 0], yaw_deg: 0 }, action: 'idle', side: 'right', when: ['default', 'greet'],
    cameras: [{ id: 'wide', position: [0, 1, 2], target: [0, 1, 0], hfov_deg: 50 }] },
  { id: 'desk', slot: 's1', her: { position: [1, 0, 0], yaw_deg: 90 }, action: 'sit',
    cameras: [{ id: 'desk_close', position: [1, 1, 2], target: [1, 1, 0], hfov_deg: 40 }, { id: 'desk_wide', position: [1, 2, 3], target: [1, 1, 0], hfov_deg: 60 }] }] };
const SUMMARY = { scene: 'inn', default: 'counter', stations: [
  { id: 'counter', cameras: ['wide'], when: ['default', 'greet'], side: 'right' },
  { id: 'desk', cameras: ['desk_close', 'desk_wide'], when: [], side: null }] };

/** A support dir with the room scene project `inn`. */
function roomProject() {
  const dir = mkdtempSync(join(tmpdir(), 'room-')), support = join(dir, 's'), room = join(support, 'scene-projects', 'inn', 'room');
  mkdirSync(room, { recursive: true });
  writeFileSync(join(support, 'scene-projects', 'inn', 'scene.json'), JSON.stringify({ label: 'Inn' }));
  writeFileSync(join(room, 'room.json'), '{}');
  writeFileSync(join(room, 'stations.json'), JSON.stringify(STATIONS));
  return { dir, support, room };
}

function recorder() {
  const posted: [string, unknown][] = [], log: string[] = [];
  return { posted, log, post: async (path: string, body: unknown) => { posted.push([path, body]); return { status: 200 }; },
    logLine: (line: string) => log.push(line) };
}

test('the report summarises stations.json; no room or no readable file reports as such', () => {
  const { dir, room } = roomProject();
  try {
    assert.deepEqual(sceneReport({ id: 'inn', dir: room }), SUMMARY);
    assert.deepEqual(sceneReport(null), { scene: null });
    assert.deepEqual(sceneReport({ id: 'inn', dir: join(dir, 'none') }), { scene: 'inn', default: null, stations: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a launch with a room package reports the scene and its stations once the renderer says hello', async () => {
  const { dir, support, room } = roomProject();
  const script = join(dir, 'avatar.mjs'), configPath = join(dir, 'config.json');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }],
    avatar_executable: process.execPath, agentd_dir: dir, python: process.execPath, agentd_port: 1, support_dir: support,
    agentd_state_dir: join(dir, 'state') }));
  const r = recorder(), reports = sceneReporter({ post: r.post, log: r.logLine });
  let settings: Record<string, unknown> = { plugins: { scene_studio: true }, scene_mode: 'box', scene_id: 'studio:inn' };
  const rooms: unknown[] = [];
  const renderer = new RendererSupervisor({ config: loadConfig(configPath), settings: () => settings, state: () => ({}),
    character: () => 'aster', link: null, captureDir: join(dir, 'captures'), prefix: [script],
    onRoom: (launched) => { rooms.push(launched); reports.launched(launched); } });
  try {
    renderer.start();
    assert.ok(await until(10, () => rooms.length === 1), JSON.stringify(renderer.state));
    assert.deepEqual(rooms[0], { id: 'inn', dir: room });
    assert.deepEqual(r.posted, []);
    reports.connected();
    assert.deepEqual(r.posted, [['/scene/active', SUMMARY]]);
    settings = { ...settings, scene_mode: 'off' };
    await renderer.restart();
    assert.ok(await until(10, () => rooms.length === 2), JSON.stringify(renderer.state));
    assert.deepEqual(rooms[1], null);
    assert.deepEqual(r.posted.at(-1), ['/scene/active', { scene: null }]);
    reports.again();
    assert.deepEqual(r.posted.length, 3);
  } finally {
    await renderer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hiding her or switching to a text-only character tells agentd no room is active', async () => {
  const { dir, support } = roomProject();
  const script = join(dir, 'avatar.mjs'), configPath = join(dir, 'config.json');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }],
    avatar_executable: process.execPath, agentd_dir: dir, python: process.execPath, agentd_port: 1, support_dir: support,
    agentd_state_dir: join(dir, 'state') }));
  const r = recorder(), reports = sceneReporter({ post: r.post, log: r.logLine });
  const settings = { plugins: { scene_studio: true }, scene_mode: 'box', scene_id: 'studio:inn' };
  let character = 'aster', launches = 0;
  const renderer = new RendererSupervisor({ config: loadConfig(configPath), settings: () => settings, state: () => ({}),
    character: () => character, link: null, captureDir: join(dir, 'captures'), prefix: [script],
    onRoom: (launched) => { if (launched !== null) launches += 1; reports.launched(launched); } });
  try {
    renderer.start();
    assert.ok(await until(10, () => launches === 1), JSON.stringify(renderer.state));
    reports.connected();
    assert.deepEqual(r.posted, [['/scene/active', SUMMARY]]);
    renderer.setEnabled(false);
    assert.ok(await until(10, () => renderer.state.kind === 'stopped'), JSON.stringify(renderer.state));
    assert.deepEqual(r.posted.at(-1), ['/scene/active', { scene: null }]);
    renderer.setEnabled(true);
    assert.ok(await until(10, () => launches === 2), JSON.stringify(renderer.state));
    reports.connected();
    assert.deepEqual(r.posted.at(-1), ['/scene/active', SUMMARY]);
    character = '';
    await renderer.restart();
    assert.equal(renderer.state.kind, 'stopped');
    assert.deepEqual(r.posted.at(-1), ['/scene/active', { scene: null }]);
  } finally {
    await renderer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A RendererSupervisor in the room `inn` running `body` as its renderer; `rooms` records each onRoom call. */
function roomRenderer(body: string, startupTimeScale?: number) {
  const { dir, support } = roomProject();
  const script = join(dir, 'avatar.mjs'), configPath = join(dir, 'config.json');
  writeFileSync(script, body);
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }],
    avatar_executable: process.execPath, agentd_dir: dir, python: process.execPath, agentd_port: 1, support_dir: support,
    agentd_state_dir: join(dir, 'state') }));
  const r = recorder(), reports = sceneReporter({ post: r.post, log: r.logLine }), rooms: unknown[] = [];
  const settings = { plugins: { scene_studio: true }, scene_mode: 'box', scene_id: 'studio:inn' };
  const renderer = new RendererSupervisor({ config: loadConfig(configPath), settings: () => settings, state: () => ({}),
    character: () => 'aster', link: null, captureDir: join(dir, 'captures'), prefix: [script], startupTimeScale,
    onRoom: (launched) => { rooms.push(launched); reports.launched(launched); } });
  return { dir, r, reports, rooms, renderer };
}

test('a renderer that exits failed tells agentd no room once; hiding her after it tells nothing more', async () => {
  const { dir, r, reports, rooms, renderer } = roomRenderer('setTimeout(() => process.exit(78), 300);\n');
  try {
    renderer.start();
    assert.ok(await until(10, () => rooms.length === 1), JSON.stringify(renderer.state));
    reports.connected();
    assert.ok(await until(10, () => renderer.state.kind === 'failed'), JSON.stringify(renderer.state));
    assert.deepEqual(rooms.slice(1), [null]);
    assert.deepEqual(r.posted.at(-1), ['/scene/active', { scene: null }]);
    renderer.setEnabled(false);
    assert.ok(await until(10, () => renderer.state.kind === 'stopped'), JSON.stringify(renderer.state));
    assert.deepEqual(rooms.slice(1), [null]);
  } finally {
    await renderer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a renderer past its startup deadline tells agentd no room once', async () => {
  const { dir, rooms, renderer } = roomRenderer('setInterval(() => {}, 1000);\n', 0.01);
  try {
    renderer.start();
    assert.ok(await until(10, () => rooms.length >= 2), JSON.stringify(renderer.state));
    assert.deepEqual(rooms[1], null);
    // Its kill then exits into the backoff without a second report.
    assert.ok(await until(10, () => renderer.state.kind === 'backoff'), JSON.stringify(renderer.state));
    assert.deepEqual(rooms.slice(1), [null]);
  } finally {
    await renderer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run without a room reports nothing', () => {
  const r = recorder(), reports = sceneReporter({ post: r.post, log: r.logLine });
  reports.launched(null);
  reports.connected();
  reports.again();
  assert.deepEqual(r.posted, []);
});

const RID = '0123456789abcdef';
const event = (data: unknown) => ({ event: 'station', id: '1', data: JSON.stringify(data) });

test('a feed `station` event decodes; anything malformed is not one', () => {
  assert.deepEqual(feedStation(event({ seq: 3, request_id: RID, station: 'desk', camera: 'desk_wide' })),
    { seq: 3, requestId: RID, station: 'desk', camera: 'desk_wide' });
  assert.deepEqual(feedStation(event({ seq: 3, request_id: RID, station: 'desk' })), { seq: 3, requestId: RID, station: 'desk' });
  for (const data of [{ seq: 3, request_id: 'r', station: 'desk' }, { seq: 3, request_id: RID }, { seq: 3, request_id: RID, station: '' },
    { request_id: RID, station: 'desk' }, { seq: 1.5, request_id: RID, station: 'desk' },
    { seq: 3, request_id: RID, station: 'desk', camera: 4 }, { seq: 3, request_id: RID, station: 'desk', extra: 1 }]) {
    assert.equal(feedStation(event(data)), null, JSON.stringify(data));
  }
  assert.equal(feedStation({ event: 'looks', data: JSON.stringify({ seq: 3, request_id: RID, station: 'desk' }) }), null);
});

test('a station event goes to sendStation and its result back to agentd', async () => {
  const r = recorder(), asked: unknown[] = [];
  let answer: ((x: CommandResult) => void) | undefined;
  const link = { sendStation: (s: { station: string; camera?: string }, onResult?: (x: CommandResult) => void) => {
    asked.push(s);
    answer = onResult;
    return true;
  } };
  const feed = stationCommands({ link, post: r.post, log: r.logLine });
  feed(event({ seq: 3, request_id: RID, station: 'desk', camera: 'desk_wide' }));
  assert.deepEqual(asked, [{ station: 'desk', camera: 'desk_wide' }]);
  assert.deepEqual(r.posted, []);
  answer!({ ok: false, reason: 'unknown_station' });
  answer!({ ok: true });
  assert.ok(await until(5, () => r.log.length === 2));
  assert.deepEqual(r.posted, [['/scene/receipts', { request_id: RID, seq: 3, ok: false, reason: 'unknown_station' }],
    ['/scene/receipts', { request_id: RID, seq: 3, ok: true }]]);
  feed({ event: 'looks', id: '2', data: '{}' });
  assert.equal(asked.length, 1);
});

test('a renderer that does not list stations gets nothing; agentd hears no_capability', async () => {
  const r = recorder(), asked: unknown[] = [];
  const feed = stationCommands({ link: { sendStation: (s) => { asked.push(s); return false; } }, post: r.post, log: r.logLine });
  feed(event({ seq: 4, request_id: RID, station: 'counter' }));
  assert.ok(await until(5, () => r.log.length === 1));
  assert.deepEqual(r.posted, [['/scene/receipts', { request_id: RID, seq: 4, ok: false, reason: 'no_capability' }]]);
});
