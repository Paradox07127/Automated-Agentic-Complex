import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { PushSource } from '../src/common/push.ts';
import { PreviewController } from '../src/main/preview/controller.ts';
import { previewOutput, PreviewSession, type PreviewSelection } from '../src/main/preview/session.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

/** The addon's client end as a test drives it: each start is one connection, the last one current. */
class FakeTransport {
  connections: ((message: Message, surface: string | null, sequence: number) => void)[] = [];
  sent: Message[] = [];
  stops = 0;
  rejectAcks = 0;
  start(onMessage: (message: Message, surface: string | null, sequence: number) => void): void {
    this.connections.push(onMessage);
  }
  send(message: Message): boolean {
    this.sent.push(message);
    if (message.op === 'ack' && this.rejectAcks > 0) {
      this.rejectAcks -= 1;
      return false;
    }
    return true;
  }
  stop(): void {
    this.stops += 1;
  }
  emit(message: Message, surface: string | null = null, sequence = 0, connection = this.connections.length - 1): void {
    this.connections[connection]!(message, surface, sequence);
  }
}

/** Draws nothing until the test says the GPU is done. */
class FakePresenter {
  active = true;
  drawing: { surface: string; done: (drawn: boolean) => void }[] = [];
  clear(): void {}
  present(surface: string, done: (drawn: boolean) => void): void {
    this.drawing.push({ surface, done });
  }
  finish(drawn = true): void {
    this.drawing.shift()!.done(drawn);
  }
}

const selection = (o: Partial<PreviewSelection> = {}): PreviewSelection => ({ package: '/lib/packages/si/1.0.0.acchar', overlay: null,
  character: 'si', clip: null, expression: null, appearance: null, request: 0, modSettings: null, loop: false, stage: false, ...o });

function session() {
  const transport = new FakeTransport(), presenter = new FakePresenter();
  const log: string[] = [];
  const s = new PreviewSession<string>({ transport, presenter, log: (line) => log.push(line) });
  return { s, transport, presenter, log };
}

test('a load connects, sends the selection and resolves once its first frame is drawn; the frame is acked after the GPU', async () => {
  const { s, transport, presenter } = session();
  let live = false;
  const loaded = s.load(selection({ clip: 'wave', appearance: 'summer', loop: true })).then(() => { live = true; });
  transport.emit({ event: 'frame', load_id: 0 }, 'old', 7);
  assert.deepEqual(transport.sent.at(-1), { op: 'ack', sequence: 7 }, 'a frame of an older load is acked, not drawn');
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 8);
  assert.equal(presenter.drawing.length, 1);
  await settle();
  assert.equal(live, false, 'not live before the GPU is done');
  presenter.finish();
  await loaded;
  assert.deepEqual(transport.sent.at(-1), { op: 'ack', sequence: 8 });
  s.disconnect();
});

test('after a package changed the next load is of a service started anew, which reads the package again', async () => {
  const { s, transport, presenter, log } = session();
  const draw = async (o: Partial<PreviewSelection>, load: number) => {
    const loaded = s.load(selection(o));
    transport.emit({ event: 'frame', load_id: load }, 'surface', load);
    presenter.finish();
    await loaded;
    return [transport.connections.length, transport.stops];
  };
  assert.deepEqual(await draw({ clip: 'wave' }, 1), [1, 0]);
  assert.deepEqual(await draw({ clip: 'bow' }, 2), [1, 0]);
  s.packagesChanged();
  assert.deepEqual([transport.stops, transport.sent.at(-1)!.op], [0, 'ack'], 'what it shows stays until the next load');
  assert.deepEqual(await draw({ clip: 'new' }, 3), [2, 1]);
  assert.deepEqual(await draw({ clip: 'wave' }, 4), [2, 1]);
  s.packagesChanged();
  presenter.active = false;
  s.syncPlayback();
  assert.equal(transport.stops, 2, 'a removed package no longer on screen can release its surfaces now');
  transport.emit({ event: 'disconnected' });
  assert.equal(log.some((line) => line.includes('failed:')), false);
  s.disconnect();
});

test('why the stage behind a dance does not show comes with its positions, and not with those of the next load', async () => {
  const transport = new FakeTransport(), presenter = new FakePresenter(), places: unknown[] = [];
  const s = new PreviewSession<string>({ transport, presenter, log: () => {}, position: (p) => places.push(p) });
  const dance = { id: 'mmd_a', folder: '/made' }, at = { t: 0, duration: 9, playing: false };
  for (const [load_id, why] of [[1, { stage_error: 'stage.acstage is not a zip file' }], [2, {}]] as const) {
    void s.load(selection({ dance, request: load_id })).catch(() => {});
    transport.emit({ event: 'loaded', load_id, ...why });
    transport.emit({ event: 'position', load_id, ...at });
  }
  assert.deepEqual(places, [{ ...at, action: 'mmd_a', stageError: 'stage.acstage is not a zip file' }, null, { ...at, action: 'mmd_a' }]);
  s.disconnect();
});

test('a stalled frame ring reconnects once and cannot ack through the new connection', async () => {
  const { s, transport, presenter } = session();
  const value = selection({ clip: 'wave' });
  const loaded = s.load(value);
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;

  transport.rejectAcks = 3;
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-b', 2);
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 3);
  presenter.finish();
  await new Promise((resolve) => setTimeout(resolve, 125));
  assert.equal(transport.stops, 1);
  assert.equal(transport.connections.length, 2);
  assert.equal(transport.sent.at(-1)?.clip, undefined, 'a one-shot already drawn is not replayed');
  presenter.finish();
  assert.ok(!transport.sent.some((m) => m.op === 'ack' && m.sequence === 3));

  const recovered = s.load(value);
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-c', 4);
  presenter.finish();
  await recovered;
  transport.rejectAcks = 2;
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-d', 5);
  presenter.finish();
  await new Promise((resolve) => setTimeout(resolve, 125));
  assert.equal(transport.stops, 2);
  assert.equal(transport.connections.length, 2, 'a persistently broken channel does not reconnect indefinitely');
  s.disconnect();
});

test('when the service goes away the load fails, and the next load connects again and takes over', async () => {
  const { s, transport, presenter, log } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'disconnected' });
  await assert.rejects(loaded, new BridgeFailure('preview_disconnected', 'the preview service went away'));
  const again = s.load(selection());
  assert.equal(transport.connections.length, 2, 'a new connection');
  // The first connection's late messages are dropped.
  transport.emit({ event: 'frame', load_id: 2 }, 'stale', 1, 0);
  assert.equal(presenter.drawing.length, 0);
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-b', 2);
  presenter.finish();
  await again;
  const pending = s.load(selection({ request: 1 }));
  s.disconnect();
  await assert.rejects(pending, new BridgeFailure('preview_disconnected', 'the window closed'));
  assert.equal(log.filter((line) => line.includes('failed:')).length, 1, 'only the service loss was a failure');
});

test('a load whose first frame never comes fails after the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s } = session();
  const failed = assert.rejects(s.load(selection()), { code: 'preview_first_frame_timeout' });
  t.mock.timers.tick(15_000);
  await failed;
  s.disconnect();
});

test('a stage plays at the speed and level the page set, also the next one and one on a new connection', async () => {
  const { s, transport, presenter } = session();
  const sent = (op: string) => transport.sent.filter((m) => m.op === op);
  const dance = (id: string) => selection({ dance: { id, folder: `/cache/${id}` } });
  s.setVolume(0.4);
  s.control({ op: 'rate', rate: 0.5 });
  assert.deepEqual(transport.sent, []);
  void s.load(dance('mmd_a')).catch(() => {});
  assert.deepEqual([sent('volume'), sent('load')[0]!.rate], [[{ op: 'volume', gain: 0.4 }], 0.5]);
  s.control({ op: 'loop', part: [2, 4] });
  s.control({ op: 'loop', part: null });
  s.control({ op: 'shift', by: 0.1 });
  s.control({ op: 'rate', rate: 1.25 });
  assert.deepEqual(transport.sent.slice(-4), [{ op: 'loop', from: 2, to: 4 }, { op: 'loop' }, { op: 'shift', by: 0.1 }, { op: 'rate', rate: 1.25 }]);
  void s.load(dance('mmd_b')).catch(() => {});
  assert.equal(sent('load')[1]!.rate, 1.25);
  s.disconnect();
  void s.load(dance('mmd_b')).catch(() => {});
  assert.equal(sent('volume').length, 2);
  presenter.drawing.length = 0;
  s.disconnect();
});

test('a new look goes to the character already loaded, playing on; one she is built with loads her again where she was', async () => {
  const { s, transport, presenter } = session();
  const look = (yaw: number, bloom = true) => ({ build: { bloom }, light: { yaw } });
  const dance = (o: Partial<PreviewSelection>) => selection({ dance: { id: 'mmd_a', folder: '/cache/mmd_a' }, ...o });
  const sent = (run: () => void) => {
    const from = transport.sent.length;
    run();
    return transport.sent.slice(from).filter((m) => m.op !== 'view' && m.op !== 'volume');
  };
  const load = (yaw: number, bloom = true) => sent(() => { void s.load(dance({ look: look(yaw, bloom) })).catch(() => {}); });
  load(0);
  const live = (yaw: number) => ({ op: 'look', look: { v: 1, type: 'set_render', ...look(yaw) } });
  assert.deepEqual(load(5), [live(5)], 'behind the load that is under way');
  transport.emit({ event: 'frame', load_id: 1 }, 'surface', 1);
  presenter.finish();
  s.control({ op: 'resume' });
  transport.emit({ event: 'position', load_id: 1, t: 12.5, duration: 60, playing: true });
  assert.deepEqual([load(10), load(20)], [[live(10)], [live(20)]]);
  await s.load(dance({ look: look(20) }));
  const [again, ...goesOn] = load(20, false);
  assert.equal(again!.op, 'load');
  assert.deepEqual(goesOn, [{ op: 'pause' }, { op: 'seek', at: 12.5 }, { op: 'resume' }]);
  assert.deepEqual(sent(() => { s.camera('mmd_b', false); s.camera('mmd_a', false); }), [{ op: 'camera', on: false }], 'only the dance it shows');
  s.disconnect();
});

test('the preview is drawn at the pixels it takes on screen, a tall or wide one at the most the service draws, in its shape', () => {
  assert.deepEqual(previewOutput({ w: 1385, h: 770 }, 2), [2768, 1540]);
  assert.deepEqual(previewOutput({ w: 1920, h: 1080 }, 2), [3072, 1728]);
  assert.deepEqual(previewOutput({ w: 2560, h: 640 }, 2), [4096, 1024]);
  assert.deepEqual(previewOutput({ w: 300, h: 150 }, 1), [480, 240], 'a small one larger than it stands, in its shape too');
});

test('a stage drawn at another size goes on where it was: playing, paused or at its end; another dance starts anew', () => {
  const { s, transport } = session();
  const at = (w: number, id = 'mmd_a') => selection({ dance: { id, folder: `/cache/${id}` }, output: [w, 1000] });
  const load = (v: PreviewSelection) => {
    const from = transport.sent.length;
    void s.load(v).catch(() => {});
    return transport.sent.slice(from).filter((m) => m.op !== 'load' && m.op !== 'view' && m.op !== 'volume');
  };
  const position = (t: number, playing: boolean) =>
    transport.emit({ event: 'position', load_id: transport.sent.findLast((m) => m.op === 'load')!.load_id, t, duration: 60, playing });
  assert.deepEqual(load(at(1000)), [{ op: 'pause' }, { op: 'seek', at: 0 }]);
  s.control({ op: 'loop', part: [10, 20] });
  s.control({ op: 'resume' });
  position(12.5, true);
  const goesOn = [{ op: 'pause' }, { op: 'loop', from: 10, to: 20 }, { op: 'seek', at: 12.5 }, { op: 'resume' }];
  assert.deepEqual(load(at(1100)), goesOn);
  // What the service says before it has gone back there.
  position(0, false);
  position(12.5, false);
  assert.deepEqual(load(at(1200)), goesOn);
  s.control({ op: 'loop', part: [2, 6] });
  assert.deepEqual(load(at(1150)), [{ op: 'pause' }, { op: 'loop', from: 2, to: 6 }, { op: 'seek', at: 6 }, { op: 'resume' }], 'a part she stands past takes her in');
  position(6, true);
  s.control({ op: 'loop', part: null });
  s.control({ op: 'pause' });
  position(6.5, false);
  assert.deepEqual(load(at(1100)), [{ op: 'pause' }, { op: 'seek', at: 6.5 }]);
  s.control({ op: 'resume' });
  position(6.6, true);
  position(60, false);
  assert.deepEqual(load(at(1200)), [{ op: 'pause' }, { op: 'seek', at: 60 }]);
  position(60, false);
  s.control({ op: 'resume' });
  assert.deepEqual(transport.sent.slice(-2), [{ op: 'seek', at: 0 }, { op: 'resume' }], 'played again from its start');
  const anew = [{ op: 'pause' }, { op: 'seek', at: 0 }];
  assert.deepEqual(load(at(1200, 'mmd_b')), anew);
  s.control({ op: 'resume' });
  position(5, true);
  transport.emit({ event: 'disconnected' });
  assert.deepEqual(load(at(1200, 'mmd_b')), anew);
  s.disconnect();
});

test('a show asked for while the renderer restarts waits for it, and is live once it is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const transport = new FakeTransport(), presenter = new FakePresenter();
  let reload = () => {};
  const s = new PreviewSession<string>({ transport, presenter, log: () => {}, reload: () => reload() });
  const controller = new PreviewController({
    view: {
      place() {}, load: async (value) => { await s.load(value); return true; }, sequence: async () => {}, view() {}, look() {}, control() {}, camera() {}, setVolume() {}, packagesChanged() {},
      hide: () => { presenter.active = false; }, onReload: (f) => { reload = f; }, progress: new PushSource('progress'), position: new PushSource('position'),
    },
    avatar: () => ({ character: 'si', appearance: null }), library: async () => ({ package: '/b.acchar', overlay: null, character: 'si', clips: [] }),
    modSettings: () => ({}), look: () => ({}), dance: () => '/made',
  });
  let said: unknown = null;
  const shown = controller.show({ x: 0, y: 0, w: 300, h: 400 }, 'mmd_a', false, 0, true).then((on) => { said = on; }, (e: unknown) => { said = e; });
  await settle();
  // The one that goes away took the load; the next one is a second in the coming.
  for (let i = 0; i < 2; i += 1) {
    transport.emit({ event: 'disconnected' });
    await settle();
    assert.equal(said, null, 'the page still loads');
    t.mock.timers.tick(1000);
    await settle();
  }
  assert.equal(transport.connections.length, 3);
  transport.emit({ event: 'frame', load_id: 3 }, 'surface', 1);
  presenter.finish();
  await shown;
  assert.equal(said, true);
  s.disconnect();
});

/** A dance drawn and played to `t` of its 60 s. */
async function stage(t: number, playing: boolean) {
  const o = session();
  const loaded = o.s.load(selection({ dance: { id: 'mmd_a', folder: '/made' } }));
  o.transport.emit({ event: 'frame', load_id: 1 }, 'surface', 1);
  o.presenter.finish();
  await loaded;
  o.s.control({ op: 'resume' });
  const position = (at: number, plays: boolean, load_id = 1) => o.transport.emit({ event: 'position', load_id, t: at, duration: 60, playing: plays });
  position(t, playing);
  const sent = (run: () => void) => {
    const from = o.transport.sent.length;
    run();
    return o.transport.sent.slice(from).filter((m) => m.op !== 'ack');
  };
  const look = (active: boolean) => {
    o.presenter.active = active;
    o.s.syncPlayback();
  };
  return { ...o, position, sent, look };
}

test('a dance that has ended stands at its end after the window was away, and plays again only when asked', async () => {
  const { s, position, sent, look } = await stage(60, false);
  assert.deepEqual(sent(() => look(false)), [{ op: 'pause' }]);
  assert.deepEqual(sent(() => look(true)), [{ op: 'seek', at: 60 }]);
  position(60, false);
  assert.deepEqual(sent(() => s.control({ op: 'resume' })), [{ op: 'seek', at: 0 }, { op: 'resume' }]);
  position(60, false);
  s.control({ op: 'seek', at: 30 });
  position(30, false);
  look(false);
  assert.deepEqual(sent(() => look(true)), [{ op: 'seek', at: 30 }], 'the service stands where the page put an ended dance');
  s.disconnect();
});

test('a dance that plays on a new connection after a stalled frame keeps its repeated part', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, transport, position, sent } = await stage(5, true);
  s.control({ op: 'loop', part: [2, 9] });
  position(5, true);
  transport.rejectAcks = 2;
  transport.emit({ event: 'frame', load_id: 0 }, 'old', 2);
  assert.deepEqual(sent(() => t.mock.timers.tick(100)).filter((m) => m.op !== 'load' && m.op !== 'view' && m.op !== 'volume'),
    [{ op: 'pause' }, { op: 'loop', from: 2, to: 9 }, { op: 'seek', at: 5 }, { op: 'resume' }]);
  s.disconnect();
});

test('a dance whose first frame did not come before the window was hidden is given up on after the window is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, presenter } = session();
  let said: unknown = null;
  void s.load(selection({ dance: { id: 'mmd_a', folder: '/made' } })).catch((e: unknown) => { said = (e as BridgeFailure).code; });
  presenter.active = false;
  s.syncPlayback();
  t.mock.timers.tick(15_000);
  presenter.active = true;
  s.syncPlayback();
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(said, 'preview_first_frame_timeout');
});

const RECT = { x: 0, y: 0, w: 300, h: 400 };
type ControllerOptions = ConstructorParameters<typeof PreviewController>[0];

/** A controller over a view that keeps what it loads; `load` is the view's answer. */
function controlled(o: Partial<ControllerOptions> = {}, load: () => Promise<boolean> = async () => true) {
  const loads: PreviewSelection[] = [];
  const controller = new PreviewController({
    view: {
      place() {}, load: (value) => { loads.push(value as PreviewSelection); return load(); }, sequence: async () => {}, view() {}, look() {}, control() {}, camera() {}, setVolume() {},
      packagesChanged() {}, hide() {}, onReload() {}, progress: new PushSource('progress'), position: new PushSource('position'),
    },
    avatar: () => ({ character: 'si', appearance: null }), library: async () => libraryAt('/a.acchar'),
    modSettings: () => ({}), look: () => ({}), dance: () => '/made', ...o,
  });
  return { controller, loads };
}
const libraryAt = (path: string) => ({ package: path, overlay: null, character: 'si', clips: [{ clip: 'wave', actionID: 'wave' }] });

test('a show that a newer one replaced answers with the outcome of the newer one, also when its own load is drawn', async () => {
  const drawn = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
  const { controller, loads } = controlled({}, () => drawn[loads.length - 1]!.promise);
  const first = controller.show(RECT, null, false, 0);
  await settle();
  const second = controller.show(RECT, 'wave', false, 1);
  await settle();
  drawn[0]!.resolve(true);
  drawn[1]!.resolve(false);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
});

test('no show loads her at a size that is still changing', async () => {
  const { controller, loads } = controlled();
  await controller.show(RECT, null, false, 0);
  const wider = { ...RECT, w: 400 };
  void controller.show(wider, null, false, 0);
  const scrolled = controller.show({ ...wider, y: 20 }, null, false, 0);
  await settle();
  assert.equal(loads.length, 1);
  assert.equal(await scrolled, true);
  assert.equal(loads.length, 2);
});

test('the preview reads her library again when it had no answer, and when her package changed while it was read', async () => {
  const first = Promise.withResolvers<ReturnType<typeof libraryAt>>();
  const answers = [Promise.resolve(null), first.promise, Promise.resolve(libraryAt('/new.acchar'))];
  const { controller, loads } = controlled({ library: () => answers.shift()! });
  await assert.rejects(controller.show(RECT, null, false, 0), { code: 'unknown_character' });
  const shown = controller.show(RECT, null, false, 0);
  controller.packagesChanged();
  first.resolve(libraryAt('/old.acchar'));
  assert.equal(await shown, true);
  assert.deepEqual(loads.map((l) => l.package), ['/new.acchar']);
});

test('a dance that cannot be made ends the wait for the dance before it', async () => {
  const waits: AbortSignal[] = [];
  const { controller } = controlled({ dance: (_character, id, signal) => {
    waits.push(signal);
    if (id === 'mmd_b') throw new Error('no dances');
    return new Promise<string>(() => {});
  } });
  void controller.show(RECT, 'mmd_a', false, 0, true);
  await settle();
  await assert.rejects(controller.show(RECT, 'mmd_b', false, 0, true), /no dances/);
  assert.equal(waits[0]!.aborted, true);
});

test('a generated clip that arrives after the preview was closed and opened again does not play', async () => {
  const { controller, loads } = controlled();
  const files = Promise.withResolvers<{ meta: string; keys: string }>();
  await controller.show(RECT, null, false, 0);
  const played = controller.playGenerated(() => files.promise);
  controller.hide();
  await controller.show(RECT, null, false, 0);
  files.resolve({ meta: import.meta.filename, keys: import.meta.filename });
  assert.equal(await played, false);
  assert.equal(loads.at(-1)!.generated, undefined);
});
