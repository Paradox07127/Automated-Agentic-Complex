// The room preview: a load with `room`, the `station` request over it, the fallback to a load without the room when the service
// refuses it, the controller's station and room state, and the ops' checks.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { type PreviewHost, previewOps } from '../src/main/ops/preview.ts';
import { PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import { type PreviewRoom, PreviewSession, type PreviewSelection, roomOutput, type StationRequest } from '../src/main/preview/session.ts';
import { previewRoom } from '../src/main/renderer/studio.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

class FakeTransport {
  connections: ((json: string, surface: string | null, sequence: number) => void)[] = [];
  sent: Message[] = [];
  start(_service: string, onMessage: (json: string, surface: string | null, sequence: number) => void): void { this.connections.push(onMessage); }
  send(json: string): boolean { this.sent.push(JSON.parse(json) as Message); return true; }
  stop(): void {}
  emit(message: Message, surface: string | null = null, sequence = 0): void { this.connections.at(-1)!(JSON.stringify(message), surface, sequence); }
  loads(): Message[] { return this.sent.filter((m) => m.op === 'load'); }
}

class FakePresenter {
  active = true;
  clear(): void {}
  present(_surface: string, done: (drawn: boolean) => void): void { done(true); }
}

const ROOM = '/rooms/inn';
const selection = (o: Partial<PreviewSelection> = {}): PreviewSelection => ({ package: '/lib/si.acchar', overlay: null, character: 'si', clip: null,
  expression: null, rate: 1, appearance: null, request: 0, modSettings: null, loop: false, ...o });

function session() {
  const transport = new FakeTransport(), log: string[] = [];
  const s = new PreviewSession<string>({ transport, service: 'test.preview', presenter: new FakePresenter(), log: (l) => log.push(l), firstFrameTimeout: 5000 });
  return { s, transport, log };
}

test('a room load carries room {dir, station, camera}; another station of it loads nothing; station sends its request', async () => {
  const { s, transport } = session();
  const loaded = s.load(selection({ room: { dir: ROOM, station: 'chat', camera: 'main' }, output: [1920, 1080] }));
  assert.deepEqual(transport.loads()[0], { op: 'load', package: '/lib/si.acchar', overlay: null, character: 'si', rate: 1, load_id: 1,
    output: [1920, 1080], room: { dir: ROOM, station: 'chat', camera: 'main' } });
  transport.emit({ event: 'frame', load_id: 1 }, 'a', 1);
  await loaded;
  assert.deepEqual(s.room, { dir: ROOM, station: 'chat', camera: 'main' });
  await s.load(selection({ room: { dir: ROOM, station: 'read' }, output: [1920, 1080] }));
  assert.equal(transport.loads().length, 1, 'another opening station of the same room is the same selection');

  const moved = s.station({ station: 'read', camera: 'wide', skip: true });
  assert.deepEqual(transport.sent.at(-1), { op: 'station', station: 'read', camera: 'wide', skip: true });
  transport.emit({ event: 'station', load_id: 1, station: 'read', camera: 'wide' });
  await moved;
  assert.deepEqual(s.room, { dir: ROOM, station: 'read', camera: 'wide' });
  s.disconnect();
});

test('a station the room lacks rejects that request alone; the room load stays live', async () => {
  const { s, transport } = session();
  const loaded = s.load(selection({ room: { dir: ROOM } }));
  transport.emit({ event: 'frame', load_id: 1 }, 'a', 1);
  await loaded;
  const moved = s.station({ station: 'nowhere' });
  assert.deepEqual(transport.sent.at(-1), { op: 'station', station: 'nowhere' });
  transport.emit({ event: 'error', load_id: 1, op: 'station', reason: 'preview_request_invalid', detail: 'unknown_station nowhere:-' });
  await assert.rejects(moved, { code: 'preview_request_invalid', detail: 'unknown_station nowhere:-' });
  assert.deepEqual(s.room, { dir: ROOM });
  // Still live: the same selection loads nothing and resolves at once.
  await s.load(selection({ room: { dir: ROOM } }));
  assert.equal(transport.loads().length, 1);
  s.disconnect();
});

test('a service that refuses the room (Windows) gets the same load without it, and later loads of that room go without it', async () => {
  const { s, transport, log } = session();
  let live = false;
  const loaded = s.load(selection({ room: { dir: ROOM, station: 'chat' } })).then(() => { live = true; });
  transport.emit({ event: 'error', load_id: 1, reason: 'preview_request_invalid', detail: 'Preview room scenes are not supported on Windows' });
  await settle();
  const again = transport.loads()[1]!;
  assert.equal(again.load_id, 2);
  assert.equal(again.room, undefined);
  assert.match(log.join('\n'), /room \/rooms\/inn refused, loading without it: preview_request_invalid/);
  assert.equal(s.room, null);
  await assert.rejects(s.station({ station: 'read' }), { code: 'unavailable' });
  transport.emit({ event: 'frame', load_id: 2 }, 'a', 1);
  await loaded;
  assert.equal(live, true, 'the page\'s show resolves with the plain preview');
  s.load(selection({ room: { dir: ROOM }, request: 1 })).catch(() => {});
  assert.equal(transport.loads()[2]!.room, undefined);
  s.disconnect();
});

test('a load without room sends no room field', () => {
  const { s, transport } = session();
  s.load(selection({ clip: 'wave' })).catch(() => {});
  assert.equal('room' in transport.loads()[0]!, false);
  s.disconnect();
});

test('roomOutput is 16:9 at 720, 1080 or 1440 lines, whichever first covers the rect', () => {
  assert.deepEqual(roomOutput({ w: 1200, h: 700 }, 1), [1280, 720]);
  assert.deepEqual(roomOutput({ w: 1200, h: 700 }, 1.5), [1920, 1080]);
  assert.deepEqual(roomOutput({ w: 1600, h: 600 }, 2), [2560, 1440]);
  assert.deepEqual(roomOutput({ w: 4000, h: 3000 }, 2), [2560, 1440]);
});

class RoomView implements PreviewView {
  loads: PreviewSelection[] = [];
  stations: StationRequest[] = [];
  room: PreviewRoom | null = null;
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(): void {}
  async load(s: PreviewSelection): Promise<boolean> { this.loads.push(s); this.room = s.room ?? null; return true; }
  async sequence(): Promise<void> {}
  view(): void {}
  hide(): void {}
  control(): void {}
  async station(r: StationRequest): Promise<void> { this.stations.push(r); }
}

test('the controller shows the selected room at the asked station, keeps where station moved her, and reports the stations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-room-'));
  try {
    writeFileSync(join(dir, 'stations.json'), JSON.stringify({ default: 'hall', stations: [
      { id: 'hall', cameras: [{ id: 'main' }, { id: 'wide' }], when: ['default'], side: 'right' },
      { id: 'chat', cameras: [{ id: 'main' }, { id: 'close' }], when: ['talk'], side: 'left' }] }));
    const view = new RoomView();
    let room: { id: string; dir: string } | null = { id: 'inn', dir };
    const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), room: () => room,
      library: async () => ({ package: '/b.acchar', overlay: null, character: 'si', clips: [] }) });
    const rect = { x: 0, y: 0, w: 1280, h: 720 };
    assert.deepEqual(c.roomState(), { scene: 'inn', on: false, station: null, camera: null, default: 'hall', stations: [
      { id: 'hall', cameras: ['main', 'wide'], when: ['default'], side: 'right' }, { id: 'chat', cameras: ['main', 'close'], when: ['talk'], side: 'left' }] });
    await c.show(rect, null, false, 0, false, {});
    assert.deepEqual(view.loads[0]!.room, { dir });
    assert.deepEqual([c.roomState().on, c.roomState().station, c.roomState().camera], [true, 'hall', 'main']);
    await c.station({ station: 'chat', camera: 'close' });
    assert.deepEqual(view.stations, [{ station: 'chat', camera: 'close' }]);
    assert.deepEqual([c.roomState().station, c.roomState().camera], ['chat', 'close']);
    // A show after the move that names no station opens where she is.
    await c.show({ ...rect, w: 1920, h: 1080 }, null, false, 0, false, {});
    assert.deepEqual(view.loads[1]!.room, { dir, station: 'chat', camera: 'close' });
    await c.show(rect, null, false, 0, false, null);
    assert.equal(view.loads[2]!.room, undefined);
    assert.equal(c.roomState().on, false);
    room = null;
    await assert.rejects(c.station({ station: 'chat' }), { code: 'unavailable' });
    assert.deepEqual(c.roomState(), { scene: null, on: false, station: null, camera: null, default: null, stations: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Like the session: a load of the room already drawn, at another station, loads nothing and leaves her where she stands. */
class KeepingRoomView extends RoomView {
  override async load(s: PreviewSelection): Promise<boolean> {
    this.loads.push(s);
    if (this.room === null || s.room?.dir !== this.room.dir) this.room = s.room ?? null;
    return true;
  }
  override async station(r: StationRequest): Promise<void> {
    this.stations.push(r);
    this.room = { dir: this.room!.dir, station: r.station, ...(r.camera !== undefined && { camera: r.camera }) };
  }
}

test('a show that asks a station puts her there, over where an earlier page moved her; one without keeps her place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-room-'));
  try {
    writeFileSync(join(dir, 'stations.json'), JSON.stringify({ default: 'hall', stations: [
      { id: 'hall', cameras: [{ id: 'main' }], when: ['default'], side: 'right' },
      { id: 'cards', cameras: [{ id: 'main' }], when: ['play'], side: 'left' }] }));
    const view = new KeepingRoomView();
    const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), room: () => ({ id: 'inn', dir }),
      library: async () => ({ package: '/b.acchar', overlay: null, character: 'si', clips: [] }) });
    const rect = { x: 0, y: 0, w: 1280, h: 720 };
    // The play page's backdrop: opens at hall, then moves her to the card table.
    await c.show(rect, null, false, 0, false, { station: 'hall', camera: 'main' });
    await c.station({ station: 'cards', camera: 'main' });
    // The backdrop's next show at the station it moved her to moves nothing.
    await c.show(rect, null, false, 0, false, { station: 'cards', camera: 'main' });
    assert.deepEqual(view.stations, [{ station: 'cards', camera: 'main' }]);
    // The character page's stage asks for its own station.
    await c.show(rect, null, false, 0, false, { station: 'hall', camera: 'main' });
    assert.equal(c.roomState().station, 'hall');
    assert.equal(view.room?.station, 'hall');
    assert.equal(view.stations.length, 2);
    // A show that names no station leaves her where she is.
    await c.show(rect, null, false, 0, false, {});
    assert.equal(c.roomState().station, 'hall');
    assert.equal(view.stations.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sender = { mainFrame: true, origin: ORIGIN };
const call = (preview: PreviewHost | null, op: string, args: unknown[] = []) =>
  handle('main', sender, { op, args }, new Map(Object.entries(previewOps({ preview } as unknown as OpsContext))));

test('the ops pass show.room and control station to the host, check them, and answer avatar.preview.room', async () => {
  const shown: unknown[] = [], stations: StationRequest[] = [];
  const state = { scene: 'inn', on: true, station: 'chat', camera: 'main', default: 'hall', stations: [] };
  const host: PreviewHost = { show: async (_r, _a, _l, _v, _s, room) => { shown.push(room); return true; }, hide: () => {}, sequence: async () => {},
    progress: new PushSource('progress'), view: () => {}, control: () => {}, position: new PushSource('position'), facial: async () => true,
    playGenerated: async () => true, packagesChanged: () => {}, station: async (r) => { stations.push(r); }, roomState: () => state };
  await call(host, 'avatar.preview.show', [{ x: 0, y: 0, w: 10, h: 10, room: { station: 'chat', camera: 'main' } }]);
  await call(host, 'avatar.preview.show', [{ x: 0, y: 0, w: 10, h: 10 }]);
  assert.deepEqual(shown, [{ station: 'chat', camera: 'main' }, null]);
  assert.deepEqual(await call(host, 'avatar.preview.control', [{ op: 'station', station: 'read', camera: 'wide', skip: true }]), { ok: true, value: null });
  assert.deepEqual(stations, [{ station: 'read', camera: 'wide', skip: true }]);
  for (const bad of [{ op: 'station' }, { op: 'station', station: '' }, { op: 'station', station: 'a', camera: 3 }, { op: 'station', station: 'a', skip: 'no' }]) {
    assert.equal(((await call(host, 'avatar.preview.control', [bad])) as { error: { code: string } }).error.code, 'invalid_args', JSON.stringify(bad));
  }
  assert.equal(((await call(host, 'avatar.preview.show', [{ x: 0, y: 0, w: 10, h: 10, room: { station: 4 } }])) as { error: { code: string } }).error.code, 'invalid_args');
  assert.deepEqual(await call(host, 'avatar.preview.room'), { ok: true, value: state });
  assert.deepEqual(await call(null, 'avatar.preview.room'), { ok: false, error: { code: 'not_implemented', detail: 'avatar.preview.room' } });
});

test('previewRoom is the selected studio room in any viewport, and nothing without scene_studio, box mode or a room package', () => {
  const support = mkdtempSync(join(tmpdir(), 'preview-room-support-'));
  try {
    mkdirSync(join(support, 'scene-projects', 'inn', 'room'), { recursive: true });
    writeFileSync(join(support, 'scene-projects', 'inn', 'scene.json'), JSON.stringify({ label: '客栈' }));
    writeFileSync(join(support, 'scene-projects', 'inn', 'room', 'room.json'), '{}');
    const s = { plugins: { scene_studio: true }, viewport: 'window', scene_mode: 'box', scene_id: 'studio:inn' };
    assert.deepEqual(previewRoom(s, support, 'si'), { id: 'inn', dir: join(support, 'scene-projects', 'inn', 'room') });
    assert.equal(previewRoom({ ...s, plugins: { scene_studio: false } }, support, 'si'), null);
    assert.equal(previewRoom({ ...s, scene_mode: 'stage' }, support, 'si'), null);
    assert.equal(previewRoom({ ...s, scene_id: 'studio:none' }, support, 'si'), null);
  } finally {
    rmSync(support, { recursive: true, force: true });
  }
});
