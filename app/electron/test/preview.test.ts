// The character page's live preview: the session over the preview wire of the desktop renderer, the show logic and the
// `avatar.preview.*` ops.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { PREVIEW_HIDE, PREVIEW_PLACE } from '../src/common/channels.ts';
import { PushSource } from '../src/common/push.ts';
import { PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import type { MotionLibrary } from '../src/main/preview/library.ts';
import { PreviewSession, type PreviewSelection, type StageControl, type StagePosition } from '../src/main/preview/session.ts';
import { lookArguments, renderArguments } from '../src/main/renderer/supervisor.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

/** The addon's client end as a test drives it: each start is one connection, the last one current. */
class FakeTransport {
  connections: ((message: Message, surface: string | null, sequence: number) => void)[] = [];
  sent: Message[] = [];
  stops = 0;
  rejectAcks = 0;
  start(_service: string, onMessage: (message: Message, surface: string | null, sequence: number) => void): void {
    this.connections.push(onMessage);
  }
  send(json: string): boolean {
    const message = JSON.parse(json) as Message;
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
  ops(): unknown[] {
    return this.sent.map((m) => m.op);
  }
}

/** Draws nothing until the test says the GPU is done. */
class FakePresenter {
  active = true;
  drawing: { surface: string; done: (drawn: boolean) => void }[] = [];
  clears = 0;
  clear(): void {
    this.clears += 1;
  }
  present(surface: string, done: (drawn: boolean) => void): void {
    this.drawing.push({ surface, done });
  }
  finish(drawn = true): void {
    this.drawing.shift()!.done(drawn);
  }
}

const selection = (o: Partial<PreviewSelection> = {}): PreviewSelection => ({ package: '/lib/packages/si/1.0.0.acchar', overlay: null,
  character: 'si', clip: null, expression: null, rate: 1, appearance: null, request: 0, modSettings: null, loop: false, ...o });

function session(firstFrameTimeout = 5000, releaseAfter = 5000) {
  const transport = new FakeTransport(), presenter = new FakePresenter(), progress: (number | null)[] = [];
  const positions: (StagePosition | null)[] = [];
  const s = new PreviewSession<string>({ transport, service: 'test.preview', presenter,
    log: () => {}, firstFrameTimeout, releaseAfter, progress: (f) => progress.push(f), position: (p) => positions.push(p) });
  return { s, transport, presenter, progress, positions };
}

/** Lets the promise callbacks run. */

test('a load connects, sends the selection and resolves once its first frame is drawn; the frame is acked after the GPU', async () => {
  const { s, transport, presenter } = session();
  let live = false;
  const loaded = s.load(selection({ clip: 'wave', appearance: 'summer', loop: true })).then(() => { live = true; });
  assert.equal(transport.connections.length, 1);
  assert.deepEqual(transport.sent, [{ op: 'view', turn: 0, tilt: 0, zoom: 1, pan: [0, 0], frame: [0, 0, 1, 1] }, { op: 'load', package: '/lib/packages/si/1.0.0.acchar', overlay: null,
    character: 'si', rate: 1, load_id: 1, clip: 'wave', appearance: 'summer', loop: true }]);
  transport.emit({ event: 'loaded', load_id: 1, character: 'si', clip: 'wave' });
  transport.emit({ event: 'frame', load_id: 0 }, 'old', 7);
  assert.deepEqual(transport.sent.at(-1), { op: 'ack', sequence: 7 }, 'a frame of an older load is acked, not drawn');
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 8);
  assert.equal(presenter.drawing.length, 1);
  await settle();
  assert.equal(live, false, 'not live before the GPU is done');
  presenter.finish();
  await loaded;
  assert.deepEqual(transport.sent.at(-1), { op: 'ack', sequence: 8 });
  // The same selection again does not load again.
  await s.load(selection({ clip: 'wave', appearance: 'summer', loop: true }));
  assert.equal(transport.ops().filter((o) => o === 'load').length, 1);
  // A new revision of the same action plays it again on the same connection.
  s.load(selection({ clip: 'wave', appearance: 'summer', loop: true, request: 2 })).catch(() => {});
  assert.deepEqual(transport.sent.at(-1), { op: 'load', package: '/lib/packages/si/1.0.0.acchar', overlay: null, character: 'si',
    rate: 1, load_id: 2, clip: 'wave', appearance: 'summer', loop: true });
  assert.equal(transport.connections.length, 1);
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

test('off screen past releaseAfter it ends the connection; the next load connects anew and does not replay a drawn one-shot', async () => {
  const { s, transport, presenter } = session(5000, 20);
  const loaded = s.load(selection({ clip: 'wave' }));
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;
  presenter.active = false;
  s.syncPlayback();
  assert.deepEqual(transport.sent.at(-1), { op: 'pause' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(transport.stops, 1, 'the service process can exit');
  presenter.active = true;
  s.syncPlayback();
  assert.deepEqual(transport.sent.at(-1), { op: 'pause' }, 'nothing to resume on an ended connection');
  const again = s.load(selection({ clip: 'wave' }));
  assert.equal(transport.connections.length, 2);
  assert.deepEqual(transport.sent.at(-1), { op: 'load', package: '/lib/packages/si/1.0.0.acchar', overlay: null, character: 'si',
    rate: 1, load_id: 2 }, 'her idle, not the drawn one-shot');
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-b', 1);
  presenter.finish();
  await again;
  s.disconnect();
});

test('when the service goes away the load fails, and the next load connects again and takes over', async () => {
  const { s, transport, presenter } = session();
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
  s.disconnect();
});

test('closing the window ends the connection: the pending load fails, its messages and GPU completions are dropped, and a new window connects anew', async () => {
  const { s, transport, presenter } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 5);
  s.disconnect();
  assert.equal(transport.stops, 1);
  await assert.rejects(loaded, new BridgeFailure('preview_disconnected', 'the window closed'));
  const before = transport.sent.length;
  presenter.finish();
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 6, 0);
  assert.equal(transport.sent.length, before, 'no ack on a closed connection');
  assert.equal(presenter.drawing.length, 0);
  // Within the service's 0.25 s the new connection takes over the same process; either way it starts fresh.
  const next = s.load(selection());
  assert.equal(transport.connections.length, 2);
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-a', 1);
  presenter.finish();
  await next;
  s.disconnect();
});

test('a load whose first frame never comes fails after the timeout', async () => {
  const { s } = session(20);
  await assert.rejects(s.load(selection()), new BridgeFailure('preview_first_frame_timeout', 'no first frame within 20 ms'));
  s.disconnect();
});

/** Draws the current load's first frame. */
async function draw(transport: FakeTransport, presenter: FakePresenter, loaded: Promise<void>) {
  transport.emit({ event: 'frame', load_id: transport.sent.filter((m) => m.load_id !== undefined).at(-1)!.load_id }, 'surface', 1);
  presenter.finish();
  await loaded;
}

test('a load answers for its own frame only: the load it replaced is rejected, not resolved by the newer frame', async () => {
  const { s, transport, presenter } = session();
  const a = s.load(selection({ request: 1 })).then(() => 'drawn', (e: Error) => e.message);
  const b = s.load(selection({ request: 2 }));
  // The same selection again waits for its frame with it.
  const again = s.load(selection({ request: 2 }));
  await draw(transport, presenter, b);
  await again;
  assert.equal(await a, 'superseded: replaced by a newer request');
  // A sequence a load replaces does not resolve on the load's frame.
  const chain = s.sequence(['think_start'], []).then(() => 'drawn', (e: Error) => e.message);
  const c = s.load(selection({ request: 3 }));
  await draw(transport, presenter, c);
  assert.equal(await chain, 'superseded: replaced by a newer request');
  s.disconnect();
});

test('a rebuild for new render arguments or output does not replay a drawn one-shot; a loop keeps looping; after a sequence it is her idle', async () => {
  const load = (m: Message) => ({ op: 'load', package: '/lib/packages/si/1.0.0.acchar', overlay: null, character: 'si', rate: 1, ...m });
  {
    const { s, transport, presenter } = session();
    // Rebuilt before its first frame, the clip still plays.
    s.load(selection({ clip: 'wave', request: 1 })).catch(() => {});
    const first = s.load(selection({ clip: 'wave', request: 1, output: [720, 864] }));
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 2, clip: 'wave', output: [720, 864] }));
    await draw(transport, presenter, first);
    s.load(selection({ clip: 'wave', request: 1, output: [960, 1152] })).catch(() => {});
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 3, output: [960, 1152] }));
    s.load(selection({ clip: 'wave', request: 1, output: [960, 1152], renderArgs: ['--agentic-complex-outline', 'subtle'] })).catch(() => {});
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 4, output: [960, 1152], render_args: ['--agentic-complex-outline', 'subtle'] }));
    // Asked again (a new revision), it plays again.
    s.load(selection({ clip: 'wave', request: 2, output: [960, 1152] })).catch(() => {});
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 5, clip: 'wave', output: [960, 1152] }));
    s.disconnect();
  }
  {
    const { s, transport, presenter } = session();
    await draw(transport, presenter, s.load(selection({ clip: 'wave', loop: true, request: 1 })));
    const rebuilt = s.load(selection({ clip: 'wave', loop: true, request: 1, output: [720, 864] }));
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 2, clip: 'wave', loop: true, output: [720, 864] }));
    await draw(transport, presenter, rebuilt);
    await draw(transport, presenter, s.sequence(['think_start', 'idle_loop'], [0.25]));
    s.load(selection({ clip: 'wave', loop: true, request: 1, output: [960, 1152] })).catch(() => {});
    assert.deepEqual(transport.sent.at(-1), load({ load_id: 4, output: [960, 1152] }));
    s.disconnect();
  }
});

const STAGE_LOAD = { op: 'load', package: '/lib/packages/si/1.0.0.acchar', overlay: null, character: 'si', rate: 1, clip: 'A_dance', stage: true,
  action: 'mmd_a' };

test('a stage load carries stage and action and stands at 0 s paused; control reaches the service and positions of the current load the page', () => {
  const { s, transport, presenter, positions } = session();
  s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a' })).catch(() => {});
  assert.deepEqual(transport.sent.slice(1), [{ ...STAGE_LOAD, load_id: 1 }, { op: 'pause' }, { op: 'seek', at: 0 }]);
  transport.emit({ event: 'position', load_id: 0, t: 5, duration: 9, playing: true });
  transport.emit({ event: 'position', load_id: 1, t: 0, duration: 12.5, playing: false });
  assert.deepEqual(positions, [{ t: 0, duration: 12.5, playing: false, action: 'mmd_a' }], 'an older load_id is dropped');
  s.control({ op: 'resume' });
  s.control({ op: 'seek', at: 3.5 });
  s.control({ op: 'pause' });
  assert.deepEqual(transport.sent.slice(-3), [{ op: 'resume' }, { op: 'seek', at: 3.5 }, { op: 'pause' }]);
  transport.emit({ event: 'position', load_id: 1, t: 3.5, duration: 12.5, playing: false });
  // Hidden: null once, and nothing of it while off screen; back on screen paused, its frame is drawn again where it stood.
  presenter.active = false;
  s.syncPlayback();
  transport.emit({ event: 'position', load_id: 1, t: 3.5, duration: 12.5, playing: false });
  assert.deepEqual(positions.slice(1), [{ t: 3.5, duration: 12.5, playing: false, action: 'mmd_a' }, null]);
  const sent = transport.sent.length;
  presenter.active = true;
  s.syncPlayback();
  assert.deepEqual(transport.sent.slice(sent), [{ op: 'seek', at: 3.5 }]);
  s.disconnect();
});

/** A view that records what the controller asks of it. */
class FakeView implements PreviewView {
  placed: unknown[] = [];
  loads: PreviewSelection[] = [];
  hides = 0;
  controls: StageControl[] = [];
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(rect: unknown): void { this.placed.push(rect); }
  async load(s: PreviewSelection): Promise<boolean> { this.loads.push(s); return true; }
  async sequence(): Promise<void> {}
  view(): void {}
  hide(): void { this.hides += 1; }
  control(c: StageControl): void { this.controls.push(c); }
  private reload: (() => void) | null = null;
  onReload(f: () => void): void { this.reload = f; }
  lost(): void { this.reload?.(); }
}

const library: MotionLibrary = { package: '/b.acchar', overlay: null, character: 'si',
  clips: [{ clip: 'A_idle', actionID: null }, { clip: 'A_wave', actionID: 'wave' }, { clip: 'A_wave2', actionID: 'wave' }] };

test('a hide or a character switch while the library loads makes the show answer false', async () => {
  const view = new FakeView();
  let release: () => void = () => {};
  let character = 'si';
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), modSettings: () => ({}), renderArgs: () => [],
    library: () => new Promise((r) => { release = () => r(library); }) });
  const shown = c.show({ x: 0, y: 0, w: 10, h: 10 }, null, false, 0);
  c.hide();
  release();
  assert.equal(await shown, false);
  const switched = c.show({ x: 0, y: 0, w: 10, h: 10 }, null, false, 0);
  character = 'aster';
  release();
  assert.equal(await switched, false);
  assert.equal(view.loads.length, 0);
  assert.equal(view.hides, 1);
});

test('a package change (an outfit import restarts her) drops the read library: the next show plays the new package', async () => {
  const view = new FakeView();
  let current = library, appearance = 'summer', reads = 0;
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance }), modSettings: () => ({}), renderArgs: () => [], library: async () => { reads += 1; return current; } });
  const rect = { x: 0, y: 0, w: 300, h: 400 };
  await c.show(rect, null, false, 0);
  current = { ...library, package: '/b2.acchar' };
  c.packagesChanged();
  appearance = 'imported';
  await c.show(rect, null, false, 0);
  assert.deepEqual(view.loads.map((s) => [s.package, s.appearance]), [['/b.acchar', 'summer'], ['/b2.acchar', 'imported']]);
  assert.equal(reads, 2);
});

test("each show takes the desktop renderer's look arguments and her mod settings as they are then", async () => {
  const view = new FakeView();
  let settings: Record<string, unknown> = { render_aa: 'off', render_shadow: '512', render_outline: 'subtle', render_camera_yaw: 30 };
  let mods: Record<string, Record<string, number>> = {};
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library,
    renderArgs: () => lookArguments(settings), modSettings: () => mods });
  const desktop = renderArguments(settings, '/p'), look = lookArguments(settings);
  assert.deepEqual(desktop.slice(0, look.length), look, 'the desktop starts with the same list');
  for (const flag of ['--agentic-complex-camera-yaw', '--agentic-complex-render-fps', '--agentic-complex-capture-dir',
    '--agentic-complex-speech-expressions']) {
    assert.ok(desktop.includes(flag) && !look.includes(flag), flag);
  }
  const rect = { x: 0, y: 0, w: 256, h: 307 };
  await c.show(rect, 'wave', true, 1);
  assert.deepEqual(view.loads.at(-1)?.renderArgs, look);
  assert.equal(view.loads.at(-1)?.modSettings, null);
  settings = { ...settings, render_aa: 'ssaa' };
  mods = { summer: { coat: 0 } };
  await c.show(rect, 'wave', true, 1);
  assert.deepEqual(view.loads[1], { ...view.loads[0], renderArgs: lookArguments(settings), modSettings: mods });
  assert.equal(view.loads[1]!.renderArgs![1], '2');
});

/** Imports `path` with `fakes` as its `electron`: window.ts and the preload import it once each. */
let electronHooked = false;
async function withElectron<T>(fakes: Record<string, unknown>, path: string): Promise<T> {
  (globalThis as { __fakeElectron?: unknown }).__fakeElectron = fakes;
  if (!electronHooked) {
    electronHooked = true;
    const names = ['screen', 'sharedTexture', 'ipcRenderer', 'contextBridge', 'webUtils'];
    const source = names.map((n) => `export const ${n} = globalThis.__fakeElectron.${n};`).join('\n');
    let n = 0;
    registerHooks({
      resolve: (specifier, context, next) => specifier === 'electron'
        ? { url: `data:text/javascript,${encodeURIComponent(`${source}\n// ${n++}`)}`, shortCircuit: true } : next(specifier, context),
    });
  }
  return import(path) as Promise<T>;
}

test('the window pauses the service while minimized or hidden and resumes when restored', async () => {
  const transport = new FakeTransport();
  const { WindowPreview } = await withElectron<typeof import('../src/main/preview/window.ts')>(
    { screen: { getDisplayMatching: () => ({ scaleFactor: 1.75 }) }, sharedTexture: {} }, '../src/main/preview/window.ts');
  const events = new Map<string, () => void>();
  let minimized = false;
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => minimized, on: (e: string, fn: () => void) => events.set(e, fn),
    getBounds: () => ({ x: 0, y: 0, width: 1385, height: 770 }), getContentSize: () => [1385, 731],
    webContents: { send() {}, on() {}, getZoomFactor: () => 1 } };
  const addon = Object.assign(transport, { rendezvous: () => 'test.preview.1' });
  const wp = new WindowPreview({ addon: addon as never, service: addon.rendezvous(), platform: 'windows', window: () => win as never, log: () => {} });
  wp.place({ x: 0, y: 0, w: 1385, h: 686 });
  void wp.load(selection()).catch(() => {});
  await settle();
  wp.place({ x: 0, y: 0, w: 1385, h: 687 });
  minimized = true;
  events.get('minimize')!();
  assert.equal(transport.sent.at(-1)?.op, 'pause');
  minimized = false;
  events.get('restore')!();
  assert.equal(transport.sent.at(-1)?.op, 'resume');
  wp.hide();
  assert.equal(transport.sent.at(-1)?.op, 'pause');
  events.get('closed')!();
});

test('the preload sizes its canvas to the frame, keeps the drawn frame across a new place, and drops it on preview:hide', async () => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const clears: number[][] = [];
  const draws: number[][] = [];
  let receive: (e: unknown) => Promise<void> = async () => {};
  const makeCanvas = () => ({
    id: '', width: 300, height: 150, style: { cssText: '' }, parentElement: null as unknown,
    remove() { this.parentElement = null; },
    getContext: () => ({ clearRect: (...a: number[]) => clears.push(a), drawImage: (_f: unknown, ...a: number[]) => draws.push(a) }),
  });
  const canvases: ReturnType<typeof makeCanvas>[] = [];
  const root = { appendChild: (c: { parentElement: unknown }) => { c.parentElement = root; } };
  const createElement = () => {
    const canvas = makeCanvas();
    canvases.push(canvas);
    return canvas;
  };
  Object.assign(globalThis, { devicePixelRatio: 2, document: { createElement, querySelector: () => null, documentElement: root } });
  await withElectron({
    ipcRenderer: { sendSync: () => ({ surface: 'main' }), on: (channel: string, fn: (...args: unknown[]) => void) => handlers.set(channel, fn) },
    contextBridge: { executeInMainWorld() {} }, sharedTexture: { setSharedTextureReceiver(fn: typeof receive) { receive = fn; } }, webUtils: {},
  }, '../src/preload/index.ts');
  let released = 0;
  const frame = (w: number, h: number) => receive({ importedSharedTexture: { release() { released += 1; },
    getVideoFrame: () => ({ displayWidth: w, displayHeight: h, close() {} }) } });
  handlers.get(PREVIEW_PLACE)!({}, { x: 0, y: 0, w: 300, h: 400 });
  const canvas = canvases[0]!;
  assert.equal(canvas.parentElement, root);
  await frame(480, 576);
  assert.deepEqual([canvas.width, canvas.height, draws], [480, 576, [[0, 0, 480, 576]]]);
  // A resize places again: setting the canvas's size would clear her until the next frame.
  handlers.get(PREVIEW_PLACE)!({}, { x: 0, y: 0, w: 320, h: 400 });
  assert.deepEqual([canvas.width, canvas.height, clears], [480, 576, []]);
  assert.match(canvas.style.cssText, /object-fit:contain/);
  handlers.get(PREVIEW_HIDE)!({});
  assert.equal(canvas.parentElement, null);
  assert.equal(canvas.width, 0);
  await frame(480, 576);
  assert.equal(released, 2);
  assert.equal(draws.length, 1, 'a frame already on its way while hiding was released without drawing');
  handlers.get(PREVIEW_PLACE)!({}, { x: 0, y: 0, w: 240, h: 240 });
  assert.equal(canvases.length, 2);
  assert.equal(canvases[1]!.parentElement, root);
  assert.equal(canvases[1]!.width, 300);
});
