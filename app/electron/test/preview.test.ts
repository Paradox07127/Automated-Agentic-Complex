// The character page's live preview: the session over the preview wire of the desktop renderer, the show logic, the motion library it
// reads and the `avatar.preview.*` ops.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { BridgeFailure, handle } from '../src/common/bridge.ts';
import { PREVIEW_HIDE, PREVIEW_PLACE } from '../src/common/channels.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { type PreviewHost, previewOps } from '../src/main/ops/preview.ts';
import { PreviewController, previewFailureRecord, type PreviewView } from '../src/main/preview/controller.ts';
import { loadMotionLibrary, type MotionLibrary } from '../src/main/preview/library.ts';
import { type CameraView, PreviewFailure, previewOutput, PreviewSession, type PreviewSelection, type StageControl,
  type StagePosition } from '../src/main/preview/session.ts';
import { lookArguments, renderArguments } from '../src/main/renderer/supervisor.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

/** The addon's client end as a test drives it: each start is one connection, the last one current. */
class FakeTransport {
  connections: ((json: string, surface: string | null, sequence: number) => void)[] = [];
  sent: Message[] = [];
  stops = 0;
  start(_service: string, onMessage: (json: string, surface: string | null, sequence: number) => void): void {
    this.connections.push(onMessage);
  }
  send(json: string): boolean {
    this.sent.push(JSON.parse(json) as Message);
    return true;
  }
  stop(): void {
    this.stops += 1;
  }
  emit(message: Message, surface: string | null = null, sequence = 0, connection = this.connections.length - 1): void {
    this.connections[connection]!(JSON.stringify(message), surface, sequence);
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

const selection = (o: Partial<PreviewSelection> = {}): PreviewSelection => ({ bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64),
  character: 'si', clip: null, expression: null, rate: 1, appearance: null, request: 0, modSettings: null, loop: false, ...o });

function session(firstFrameTimeout = 5000, releaseAfter = 5000) {
  const transport = new FakeTransport(), presenter = new FakePresenter(), logs: string[] = [], progress: (number | null)[] = [];
  const positions: (StagePosition | null)[] = [];
  const s = new PreviewSession<string>({ transport, service: 'test.preview', presenter,
    log: (l) => logs.push(l), firstFrameTimeout, releaseAfter, progress: (f) => progress.push(f), position: (p) => positions.push(p) });
  return { s, transport, presenter, logs, progress, positions };
}

/** Lets the promise callbacks run. */

test('a load connects, sends the selection and resolves once its first frame is drawn; the frame is acked after the GPU', async () => {
  const { s, transport, presenter } = session();
  let live = false;
  const loaded = s.load(selection({ clip: 'wave', appearance: 'summer', loop: true })).then(() => { live = true; });
  assert.equal(transport.connections.length, 1);
  assert.deepEqual(transport.sent, [{ op: 'view', turn: 0, tilt: 0, zoom: 1, pan: [0, 0], frame: [0, 0, 1, 1] }, { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64),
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
  assert.deepEqual(transport.sent.at(-1), { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si',
    rate: 1, load_id: 2, clip: 'wave', appearance: 'summer', loop: true });
  assert.equal(transport.connections.length, 1);
  s.disconnect();
});

test('off screen it pauses the service and acks frames undrawn; back on screen it resumes', async () => {
  const { s, transport, presenter } = session();
  presenter.active = false;
  const loaded = s.load(selection());
  assert.deepEqual(transport.ops(), ['view', 'load', 'pause']);
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 3);
  assert.equal(presenter.drawing.length, 0);
  assert.deepEqual(transport.sent.at(-1), { op: 'ack', sequence: 3 });
  s.syncPlayback();
  assert.deepEqual(transport.ops(), ['view', 'load', 'pause', 'ack'], 'no change, nothing sent');
  presenter.active = true;
  s.syncPlayback();
  assert.deepEqual(transport.sent.at(-1), { op: 'resume' });
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 4);
  presenter.finish();
  await loaded;
  presenter.active = false;
  s.syncPlayback();
  assert.deepEqual(transport.sent.at(-1), { op: 'pause' });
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
  assert.deepEqual(transport.sent.at(-1), { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si',
    rate: 1, load_id: 2 }, 'her idle, not the drawn one-shot');
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-b', 1);
  presenter.finish();
  await again;
  s.disconnect();
});

test('the release after releaseAfter off screen and a first-frame wait that ends off screen are logged', async () => {
  const { s, presenter, logs } = session(10, 30);
  presenter.active = false;
  const loaded = s.load(selection()).then(() => null, (e: unknown) => e);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(logs, ['character preview load_id=1 no first frame yet: off screen, waits again on resume',
    'character preview load_id=1 released: off screen for 0.03 s']);
  assert.deepEqual(await loaded, new PreviewFailure('preview_disconnected', 'released off screen'));
});

test('back on screen before releaseAfter it resumes on the same connection', async () => {
  const { s, transport, presenter } = session(5000, 40);
  const loaded = s.load(selection());
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;
  presenter.active = false;
  s.syncPlayback();
  await new Promise((r) => setTimeout(r, 10));
  presenter.active = true;
  s.syncPlayback();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(transport.stops, 0);
  assert.deepEqual(transport.sent.at(-1), { op: 'resume' });
  s.disconnect();
});

test('an error of the current load fails it and pauses; an error of another load is ignored', async () => {
  const { s, transport, logs } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'error', load_id: 9, reason: 'old' });
  transport.emit({ event: 'error', load_id: 1, reason: 'preview_pack_load_failed', detail: 'Invalid independent preview request' });
  await assert.rejects(loaded, new PreviewFailure('preview_pack_load_failed', 'Invalid independent preview request'));
  assert.deepEqual(transport.sent.at(-1), { op: 'pause' });
  assert.match(logs.join('\n'), /load_id=1 failed: preview_pack_load_failed: Invalid independent preview request/);
  // A failed selection loads again when asked again; a reason that is no code is the detail of preview_pack_load_failed.
  const again = s.load(selection());
  assert.deepEqual(transport.sent.at(-1)?.load_id, 2);
  transport.emit({ event: 'error', load_id: 2, reason: 'Missing clip wave' });
  await assert.rejects(again, new PreviewFailure('preview_pack_load_failed', 'Missing clip wave'));
  s.disconnect();
});

test('when the service goes away the load fails, and the next load connects again and takes over', async () => {
  const { s, transport, presenter } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'disconnected' });
  await assert.rejects(loaded, new PreviewFailure('preview_disconnected', 'the preview service went away'));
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

test('closing the window ends the connection: the pending load fails, logged, its messages and GPU completions are dropped, and a new window connects anew', async () => {
  const { s, transport, presenter, logs } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 5);
  s.disconnect();
  assert.equal(transport.stops, 1);
  await assert.rejects(loaded, new PreviewFailure('preview_disconnected', 'the window closed'));
  assert.deepEqual(logs, ['character preview load_id=1 failed: preview_disconnected: the window closed']);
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

test('sequence needs a drawn load, sends a new load_id and resolves on its first frame', async () => {
  const { s, transport, presenter } = session();
  await assert.rejects(s.sequence(['a'], []), new PreviewFailure('preview_disconnected', 'no drawn load to sequence on'));
  const loaded = s.load(selection());
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;
  const played = s.sequence(['think_start', 'idle_loop'], [0.25]);
  await settle();
  assert.deepEqual(transport.sent.at(-1), { op: 'sequence', clips: ['think_start', 'idle_loop'], blend_s: [0.25], load_id: 2 });
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-b', 2);
  assert.equal(presenter.drawing.length, 0, 'the load\'s frame is not the sequence\'s');
  transport.emit({ event: 'frame', load_id: 2 }, 'surface-b', 3);
  presenter.finish();
  await played;
  s.disconnect();
});

test('a load whose first frame never comes fails after the timeout', async () => {
  const { s } = session(20);
  await assert.rejects(s.load(selection()), new PreviewFailure('preview_first_frame_timeout', 'no first frame within 20 ms'));
  s.disconnect();
});

test('off screen the first-frame wait does not run out: the service is paused, so no frame can come', async () => {
  const { s, transport, presenter } = session(20);
  presenter.active = false;
  let outcome = 'pending';
  const loaded = s.load(selection()).then(() => { outcome = 'drawn'; }, (e: Error) => { outcome = e.message; });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(outcome, 'pending');
  presenter.active = true;
  s.syncPlayback();
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;
  assert.equal(outcome, 'drawn');
  s.disconnect();
});

test('a load the transport cannot send fails at once with why', async () => {
  const { s, transport } = session(2000);
  transport.send = (json: string) => { transport.sent.push(JSON.parse(json) as Message); return false; };
  const started = performance.now();
  await assert.rejects(s.load(selection()), new PreviewFailure('preview_disconnected', 'request not sent: too large or the connection is gone'));
  assert.ok(performance.now() - started < 1000);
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
  const load = (m: Message) => ({ op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si', rate: 1, ...m });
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

test('a sequence the transport cannot send fails at once with why', async () => {
  const { s, transport, presenter } = session(2000);
  await draw(transport, presenter, s.load(selection()));
  transport.send = (json: string) => { transport.sent.push(JSON.parse(json) as Message); return false; };
  const started = performance.now();
  await assert.rejects(s.sequence(['think_start'], []), new PreviewFailure('preview_disconnected', 'request not sent: too large or the connection is gone'));
  assert.ok(performance.now() - started < 1000);
  s.disconnect();
});

test('after a sequence over a loop, every later rebuild of the same playback stays her idle', async () => {
  const { s, transport, presenter } = session();
  await draw(transport, presenter, s.load(selection({ clip: 'wave', loop: true, request: 1 })));
  await draw(transport, presenter, s.sequence(['think_start', 'idle_loop'], [0.25]));
  s.load(selection({ clip: 'wave', loop: true, request: 1, output: [720, 864] })).catch(() => {});
  assert.equal(transport.sent.at(-1)?.clip, undefined);
  s.load(selection({ clip: 'wave', loop: true, request: 1, output: [960, 1152] })).catch(() => {});
  assert.equal(transport.sent.at(-1)?.load_id, 4);
  assert.equal(transport.sent.at(-1)?.clip, undefined, 'the superseded loop does not start again');
  assert.equal(transport.sent.at(-1)?.loop, undefined);
  s.disconnect();
});

test('a load that builds anew reports its progress, loaded as 0.95 and null once drawn, and clears the canvas once', async () => {
  const { s, transport, presenter, progress } = session();
  const loaded = s.load(selection());
  transport.emit({ event: 'progress', load_id: 0, fraction: 0.3 });
  assert.deepEqual(progress, [], 'an older load\'s progress is dropped');
  assert.equal(presenter.clears, 0);
  for (const fraction of [0.05, 0.6, 0.85]) transport.emit({ event: 'progress', load_id: 1, fraction });
  assert.equal(presenter.clears, 1, 'once per load');
  transport.emit({ event: 'loaded', load_id: 1, character: 'si', clip: null });
  assert.deepEqual(progress, [0.05, 0.6, 0.85, 0.95]);
  await draw(transport, presenter, loaded);
  assert.deepEqual(progress, [0.05, 0.6, 0.85, 0.95, null], 'the first frame ends it');
  // Only the clip changes: no progress, no clear; the old frame stays until the new clip's.
  const clip = s.load(selection({ clip: 'wave' }));
  transport.emit({ event: 'loaded', load_id: 2, character: 'si', clip: 'wave' });
  await draw(transport, presenter, clip);
  assert.equal(progress.length, 5);
  assert.equal(presenter.clears, 1);
  // A full load that a newer one replaces, or that fails, ends its progress undrawn.
  s.load(selection({ output: [720, 864] })).catch(() => {});
  transport.emit({ event: 'progress', load_id: 3, fraction: 0.05 });
  assert.equal(presenter.clears, 2);
  s.load(selection({ output: [960, 1152] })).catch(() => {});
  transport.emit({ event: 'progress', load_id: 4, fraction: 0.6 });
  transport.emit({ event: 'error', load_id: 4, reason: 'no gpu' });
  assert.deepEqual(progress.slice(5), [0.05, null, 0.6, null]);
  assert.equal(presenter.clears, 3);
  s.disconnect();
  assert.equal(progress.length, 9);
});

test('a saved light strength is one load with the new render_args; the service keeps her loaded, so no progress and no clear', async () => {
  const { s, transport, presenter, progress } = session();
  const look = (strength: number) => lookArguments({ render_light_strength: strength });
  assert.notDeepEqual(look(1.25), look(1));
  await draw(transport, presenter, s.load(selection({ renderArgs: look(1) })));
  const brighter = s.load(selection({ renderArgs: look(1.25) }));
  assert.equal(transport.ops().filter((o) => o === 'load').length, 2);
  assert.deepEqual(transport.sent.at(-1)?.render_args, look(1.25));
  transport.emit({ event: 'loaded', load_id: 2, character: 'si', clip: null });
  await draw(transport, presenter, brighter);
  assert.deepEqual(progress, []);
  assert.equal(presenter.clears, 0, 'her last frame stays until the new light\'s');
  s.disconnect();
});

test('view sends the op and keeps it: a new connection gets it again with every field before its first load, the same connection does not', () => {
  const { s, transport } = session();
  s.view({ turn: 30, tilt: 10, zoom: 0.5, pan: [0.1, -0.2], frame: [0.25, 0, 0.5, 1] });
  assert.equal(transport.connections.length, 0, 'no connection before a load');
  s.load(selection()).catch(() => {});
  assert.deepEqual(transport.sent, [{ op: 'view', turn: 30, tilt: 10, zoom: 0.5, pan: [0.1, -0.2], frame: [0.25, 0, 0.5, 1] },
    { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si', rate: 1, load_id: 1 }]);
  const later = { turn: -725.5, tilt: -80, zoom: 1.6, pan: [0, 0.4] as [number, number], frame: [0.3, 0.1, 0.4, 0.9] as [number, number, number, number] };
  s.view(later);
  assert.deepEqual(transport.sent.at(-1), { op: 'view', ...later });
  // The service keeps the view across later loads.
  s.load(selection({ clip: 'wave' })).catch(() => {});
  assert.deepEqual(transport.ops().slice(-2), ['view', 'load']);
  transport.emit({ event: 'disconnected' });
  s.load(selection()).catch(() => {});
  assert.equal(transport.connections.length, 2);
  assert.deepEqual(transport.sent.slice(-2), [{ op: 'view', ...later }, { op: 'load', bundle: '/lib/si/runtime/bundle.json',
    sha256: 'a'.repeat(64), character: 'si', rate: 1, load_id: 3 }]);
  s.disconnect();
});

test('a session no view was asked of resets a reused service to the default view', () => {
  const { s, transport } = session();
  s.load(selection()).catch(() => {});
  transport.emit({ event: 'disconnected' });
  s.load(selection()).catch(() => {});
  assert.deepEqual(transport.ops(), ['view', 'load', 'view', 'load']);
  assert.deepEqual(transport.sent.at(-2), { op: 'view', turn: 0, tilt: 0, zoom: 1, pan: [0, 0], frame: [0, 0, 1, 1] });
  s.disconnect();
});

const STAGE_LOAD = { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si', rate: 1, clip: 'A_dance', stage: true,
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

test('a non-stage load, an error or the service going away ends the stage: null once, and control then sends nothing', () => {
  const { s, transport, positions } = session();
  s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a' })).catch(() => {});
  transport.emit({ event: 'position', load_id: 1, t: 1, duration: 12.5, playing: true });
  s.load(selection({ clip: 'wave' })).catch(() => {});
  assert.deepEqual(positions, [{ t: 1, duration: 12.5, playing: true, action: 'mmd_a' }, null]);
  assert.deepEqual(transport.sent.at(-1), { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si', rate: 1,
    load_id: 2, clip: 'wave' });
  s.control({ op: 'pause' });
  s.control({ op: 'seek', at: 1 });
  transport.emit({ event: 'position', load_id: 2, t: 1, duration: 3, playing: true });
  assert.equal(transport.sent.at(-1)?.op, 'load');
  assert.equal(positions.length, 2);
  s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a' })).catch(() => {});
  transport.emit({ event: 'position', load_id: 3, t: 0, duration: 12.5, playing: false });
  transport.emit({ event: 'error', load_id: 3, reason: 'clip does not match the track' });
  assert.deepEqual(positions.slice(2), [{ t: 0, duration: 12.5, playing: false, action: 'mmd_a' }, null]);
  s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a' })).catch(() => {});
  transport.emit({ event: 'position', load_id: 4, t: 0, duration: 12.5, playing: false });
  transport.emit({ event: 'disconnected' });
  assert.deepEqual(positions.slice(4), [{ t: 0, duration: 12.5, playing: false, action: 'mmd_a' }, null]);
});

test('a stage rebuild after its first frame plays the dance again, paused at 0 s, not her idle', async () => {
  const { s, transport, presenter } = session();
  const loaded = s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a' }));
  transport.emit({ event: 'frame', load_id: 1 }, 'surface-a', 1);
  presenter.finish();
  await loaded;
  s.load(selection({ clip: 'A_dance', stage: true, action: 'mmd_a', output: [720, 864] })).catch(() => {});
  assert.deepEqual(transport.sent.slice(-3), [{ ...STAGE_LOAD, load_id: 2, output: [720, 864] }, { op: 'pause' }, { op: 'seek', at: 0 }]);
  s.disconnect();
});

/** A view that records what the controller asks of it. */
class FakeView implements PreviewView {
  placed: unknown[] = [];
  loads: PreviewSelection[] = [];
  views: CameraView[] = [];
  hides = 0;
  controls: StageControl[] = [];
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(rect: unknown): void { this.placed.push(rect); }
  async load(s: PreviewSelection): Promise<boolean> { this.loads.push(s); return true; }
  async sequence(): Promise<void> {}
  view(v: CameraView): void { this.views.push(v); }
  hide(): void { this.hides += 1; }
  control(c: StageControl): void { this.controls.push(c); }
}

const library: MotionLibrary = { bundle: '/b.json', sha256: 'f'.repeat(64), character: 'si',
  clips: [{ clip: 'A_idle', actionID: null }, { clip: 'A_wave', actionID: 'wave' }, { clip: 'A_wave2', actionID: 'wave' }] };

test('the controller passes a view to the window preview', () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const v: CameraView = { turn: 90, tilt: 5, zoom: 0.4, pan: [0.1, 0], frame: [0, 0, 0.5, 1] };
  c.view(v);
  assert.deepEqual(view.views, [v]);
});

test('a stage show plays the action as the stage; the controller passes control and positions between page and view', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const rect = { x: 0, y: 0, w: 300, h: 400 };
  await c.show(rect, 'wave', true, 1, true);
  await c.show(rect, 'wave', false, 2);
  assert.deepEqual(view.loads.map((s) => [s.clip, s.loop, s.stage, s.action]), [['A_wave', true, true, 'wave'], ['A_wave', false, undefined, undefined]]);
  c.control({ op: 'seek', at: 2 });
  c.control({ op: 'resume' });
  assert.deepEqual(view.controls, [{ op: 'seek', at: 2 }, { op: 'resume' }]);
  assert.equal(c.position, view.position);
});

test('show plays the first clip of the action as the current character, idle without one, and reloads a library that lacks it', async () => {
  const view = new FakeView();
  let character: string | null = null, reads = 0;
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: 'summer' }),
    library: async () => { reads += 1; return library; } });
  const rect = { x: 10, y: 20.5, w: 300, h: 400 };
  await assert.rejects(c.show(rect, null, false, 0), new BridgeFailure('not_connected', 'no character on the avatar yet'));
  character = 'si';
  assert.equal(await c.show(rect, 'wave', true, 4), true);
  assert.equal(await c.show(rect, null, true, 5), true);
  assert.deepEqual(view.loads.map((s) => [s.clip, s.loop, s.request, s.appearance, s.bundle, s.sha256]),
    [['A_wave', true, 4, 'summer', '/b.json', 'f'.repeat(64)], [null, false, 5, 'summer', '/b.json', 'f'.repeat(64)]]);
  assert.equal(reads, 1, 'read once per character');
  await assert.rejects(c.show(rect, 'jump', false, 6), new BridgeFailure('failed', '这个动作不能单独预览'));
  assert.equal(reads, 2, 'a missing action reads the library again');
  assert.equal(view.placed.length, 4);
});

test('a character the library does not have is unknown_character; a failed preview op is a preview_failed record with its code and detail', async () => {
  const c = new PreviewController({ view: new FakeView(), avatar: () => ({ character: 'si', appearance: null }), library: async () => null });
  await assert.rejects(c.show({ x: 0, y: 0, w: 10, h: 10 }, null, false, 0), new BridgeFailure('unknown_character', 'no motion library of si'));
  const failed = { ok: false as const, error: { code: 'preview_first_frame_timeout', detail: 'no first frame within 15000 ms' } };
  assert.deepEqual(previewFailureRecord('avatar.preview.show', failed, 'si'),
    { component: 'host', code: 'preview_failed', message: 'si preview_first_frame_timeout', detail: 'no first frame within 15000 ms', req: 'avatar.preview.show' });
  assert.equal(previewFailureRecord('avatar.preview.show', { ok: false, error: { code: 'superseded', detail: 'replaced by a newer request' } }, 'si'), null);
  assert.equal(previewFailureRecord('avatar.preview.show', { ok: false, error: { code: 'invalid_args', detail: 'rect' } }, 'si'), null);
  assert.equal(previewFailureRecord('avatar.preview.show', { ok: true, value: true }, 'si'), null);
  assert.equal(previewFailureRecord('character.list', failed, 'si'), null);
});

test('a hide or a character switch while the library loads makes the show answer false', async () => {
  const view = new FakeView();
  let release: () => void = () => {};
  let character = 'si';
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }),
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

test('a library read that fails after a hide is not kept: the next show of her reads it again', async () => {
  const view = new FakeView();
  let reads = 0;
  let fail: (e: Error) => void = () => {};
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }),
    library: () => (reads += 1) === 1 ? new Promise((_r, reject) => { fail = reject; }) : Promise.resolve(library) });
  const rect = { x: 0, y: 0, w: 10, h: 10 };
  const shown = c.show(rect, null, false, 0);
  c.hide();
  fail(new Error('library unreadable'));
  await assert.rejects(shown, /library unreadable/);
  assert.equal(await c.show(rect, null, false, 0), true);
  assert.equal(reads, 2);
});

test('a package change (an outfit import restarts her) drops the read library: the next show plays the new bundle', async () => {
  const view = new FakeView();
  let current = library, appearance = 'summer', reads = 0;
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance }), library: async () => { reads += 1; return current; } });
  const rect = { x: 0, y: 0, w: 300, h: 400 };
  await c.show(rect, null, false, 0);
  current = { ...library, bundle: '/b2.json', sha256: 'e'.repeat(64) };
  c.packagesChanged();
  appearance = 'imported';
  await c.show(rect, null, false, 0);
  assert.deepEqual(view.loads.map((s) => [s.bundle, s.sha256, s.appearance]), [['/b.json', 'f'.repeat(64), 'summer'], ['/b2.json', 'e'.repeat(64), 'imported']]);
  assert.equal(reads, 2);
});

test('a burst of new sizes, as the stage\'s 300 ms transition makes, moves the canvas each time and loads once the size settles', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  assert.equal(await c.show({ x: 0, y: 0, w: 300, h: 400 }, null, false, 0), true);
  // One rect a frame, each show answered before the next frame comes.
  const frames: Promise<boolean>[] = [];
  for (let i = 1; i <= 18; i += 1) {
    frames.push(c.show({ x: 0, y: 0, w: 300 + 20 * i, h: 400 - 5 * i }, null, false, 0));
    await new Promise((r) => setTimeout(r, 16));
  }
  assert.equal(view.placed.length, 19, 'the canvas follows each rect');
  // A superseded show answers with the newest one's outcome.
  assert.deepEqual(await Promise.all(frames), Array(18).fill(true));
  assert.equal(view.loads.length, 2);
  // A move that keeps the size loads at once.
  const started = performance.now();
  assert.equal(await c.show({ x: 30, y: 10, w: 660, h: 310 }, null, false, 0), true);
  assert.ok(performance.now() - started < 50);
  assert.equal(view.loads.length, 3);
});

test('the show a settings save brings answers the page: a failed load rejects it, and the same show again loads again', async () => {
  const view = new FakeView();
  let fail = false;
  view.load = async (s: PreviewSelection) => { view.loads.push(s); if (fail) throw new PreviewFailure('preview_first_frame_timeout'); return true; };
  let settings: Record<string, unknown> = {};
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library,
    renderArgs: () => lookArguments(settings) });
  const rect = { x: 0, y: 0, w: 300, h: 400 };
  await c.show(rect, null, false, 0);
  fail = true;
  settings = { render_ground_shadow: 'contact' };
  await assert.rejects(c.show(rect, null, false, 0), new PreviewFailure('preview_first_frame_timeout'));
  fail = false;
  assert.equal(await c.show(rect, null, false, 0), true);
  assert.deepEqual(view.loads.map((s) => s.renderArgs?.at(-3)), ['cast', 'contact', 'contact']);
});

test('a selection with render arguments and an output sends them as render_args and output; one without sends neither', async () => {
  const { s, transport } = session();
  s.load(selection()).catch(() => {});
  assert.deepEqual(Object.keys(transport.sent.at(-1)!).sort(), ['bundle', 'character', 'load_id', 'op', 'rate', 'sha256']);
  s.load(selection({ renderArgs: ['--agentic-complex-ssaa', '1'], output: [720, 864] })).catch(() => {});
  assert.deepEqual(transport.sent.at(-1), { op: 'load', bundle: '/lib/si/runtime/bundle.json', sha256: 'a'.repeat(64), character: 'si', rate: 1,
    load_id: 2, render_args: ['--agentic-complex-ssaa', '1'], output: [720, 864] });
  // Another output is another selection.
  s.load(selection({ renderArgs: ['--agentic-complex-ssaa', '1'], output: [960, 1152] })).catch(() => {});
  assert.deepEqual(transport.sent.at(-1)?.load_id, 3);
  s.disconnect();
});

test('the output rounds the rect in device pixels up to a height bucket, the width from its aspect to a multiple of 16', () => {
  assert.deepEqual(previewOutput({ w: 250, h: 300 }, 1), [480, 576]);
  assert.deepEqual(previewOutput({ w: 250, h: 300 }, 2), [720, 864]);
  // A few pixels more or less keep the output.
  assert.deepEqual(previewOutput({ w: 252, h: 303 }, 2), [720, 864]);
  assert.deepEqual(previewOutput({ w: 400, h: 480 }, 2), [960, 1152]);
  assert.deepEqual(previewOutput({ w: 100, h: 100 }, 1), [576, 576]);
  // Past the last bucket it stays there; each side within 240–4096.
  assert.deepEqual(previewOutput({ w: 1000, h: 1200 }, 2), [1440, 1728]);
  assert.deepEqual(previewOutput({ w: 50, h: 1000 }, 1), [240, 1152]);
  // A page-wide layer goes past 2048 wide.
  assert.deepEqual(previewOutput({ w: 1200, h: 620 }, 2), [2800, 1440]);
  assert.deepEqual(previewOutput({ w: 1376, h: 836 }, 2), [2848, 1728]);
  // At the width limit the height comes down to keep the layer's aspect, to a multiple of 16 within 240–4096.
  assert.deepEqual(previewOutput({ w: 2400, h: 700 }, 2), [4096, 1184]);
  assert.deepEqual(previewOutput({ w: 8000, h: 300 }, 1), [4096, 240]);
});

test("each show takes the desktop renderer's look arguments and her mod settings as they are then", async () => {
  const view = new FakeView();
  let settings: Record<string, unknown> = { render_ssaa: false, render_shadow: '512', render_outline: 'subtle', render_camera_yaw: 30 };
  let mods: Record<string, Record<string, number>> = {};
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library,
    renderArgs: () => lookArguments(settings), modSettings: () => mods });
  const desktop = renderArguments(settings, '/p'), look = lookArguments(settings);
  assert.deepEqual(desktop.slice(0, look.length), look, 'the desktop starts with the same list');
  for (const flag of ['--agentic-complex-camera-yaw', '--agentic-complex-render-fps', '--agentic-complex-display-resolution',
    '--agentic-complex-capture-dir', '--agentic-complex-ambient', '--agentic-complex-speech-expressions']) {
    assert.ok(desktop.includes(flag) && !look.includes(flag), flag);
  }
  const rect = { x: 0, y: 0, w: 256, h: 307 };
  await c.show(rect, 'wave', true, 1);
  assert.deepEqual(view.loads.at(-1)?.renderArgs, look);
  assert.equal(view.loads.at(-1)?.modSettings, null);
  settings = { ...settings, render_ssaa: true };
  mods = { summer: { coat: 0 } };
  await c.show(rect, 'wave', true, 1);
  assert.deepEqual(view.loads[1], { ...view.loads[0], renderArgs: lookArguments(settings), modSettings: mods });
  assert.equal(view.loads[1]!.renderArgs![1], '2');
});

test('a controller without render arguments or mod settings sends a selection without them', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  await c.show({ x: 0, y: 0, w: 10, h: 10 }, null, false, 0);
  assert.deepEqual(view.loads, [{ bundle: '/b.json', sha256: 'f'.repeat(64), character: 'si', clip: null, expression: null, rate: 1,
    appearance: null, request: 0, modSettings: null, loop: false }]);
});

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

test('the motion library takes the bundle and its sha256 from character.json and maps each archive clip to its first playable action', () => {
  const dir = mkdtempSync(join(tmpdir(), 'library-'));
  try {
    const write = (path: string, value: unknown) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      const text = JSON.stringify(value);
      writeFileSync(join(dir, path), text);
      return { file: path.split('/').at(-1)!, sha256: sha(text), byte_count: Buffer.byteLength(text) };
    };
    const pkg = 'packages/si/1';
    const actions = write(`${pkg}/runtime/characters/si/animation/actions.json`, { actions: [
      { id: 'walk', section: 'move', clips: ['A_walk'] }, { id: 'gone', section: 'talk', clips: ['A_wave'], unavailable_reason: 'no' },
      { id: 'wave', section: 'talk', clips: ['A_wave', 'A_wave2'] }, { id: 'wave_again', section: 'talk', clips: ['A_wave'] }] });
    const pack = write(`${pkg}/runtime/characters/si/presentation.json`, { animation: { data: [actions] } });
    const archive = write(`${pkg}/runtime/actor/manifest.json`, { clips: [{ name: 'A_idle', length: 2 }, { name: 'A_walk', length: 1 },
      { name: 'A_wave', length: 1.5 }, { name: 'bad' }] });
    const bundle = write(`${pkg}/runtime/bundle.json`, { characters: [{ id: 'si', actor_archive: { ...archive, file: 'actor/manifest.json' },
      presentation: { ...pack, file: 'characters/si/presentation.json' } }] });
    write(`${pkg}/character.json`, { id: 'si', components: { render: { native_bundle: { ...bundle, file: 'runtime/bundle.json' } } } });
    write('current.json', { schema: 'endfield-character-library/v1', characters: [{ id: 'si', definition: { file: `${pkg}/character.json` } }] });
    const got = loadMotionLibrary(join(dir, 'current.json'), 'si')!;
    assert.match(got.bundle, /packages[\\/]si[\\/]1[\\/]runtime[\\/]bundle\.json$/);
    assert.equal(got.sha256, bundle.sha256);
    assert.deepEqual(got.clips, [{ clip: 'A_idle', actionID: null }, { clip: 'A_walk', actionID: null }, { clip: 'A_wave', actionID: 'wave' }]);
    assert.equal(loadMotionLibrary(join(dir, 'current.json'), 'nobody'), null);
    // A pack row names its document by file only, and the document is read as it is.
    writeFileSync(join(dir, pkg, 'runtime/characters/si/presentation.json'), JSON.stringify({ animation: { data: [{ file: 'actions.json' }] } }));
    writeFileSync(join(dir, pkg, 'runtime/characters/si/animation/actions.json'), '{"actions":[]}');
    assert.deepEqual(loadMotionLibrary(join(dir, 'current.json'), 'si')!.clips.map((c) => c.actionID), [null, null, null]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('on Windows the motion library takes the character directory and the sha256 its bundle entry records for vulkan/frame.bin', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'library-')));
  try {
    const write = (path: string, value: unknown) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      writeFileSync(join(dir, path), text);
      return { file: path.split('/').at(-1)!, sha256: sha(text), byte_count: Buffer.byteLength(text) };
    };
    const pkg = 'packages/si/1';
    const pack = write(`${pkg}/runtime/characters/si/presentation.json`, {});
    const archive = write(`${pkg}/runtime/actor/manifest.json`, { clips: [{ name: 'A_idle', length: 2 }] });
    const frame = write(`${pkg}/runtime/characters/si/vulkan/frame.bin`, 'EFWVKP01');
    const entry = { id: 'si', actor_archive: { ...archive, file: 'actor/manifest.json' }, presentation: { ...pack, file: 'characters/si/presentation.json' } };
    const define = (vulkan: boolean) => {
      const bundle = write(`${pkg}/runtime/bundle.json`, { characters: [vulkan ? { ...entry, vulkan_frame: { ...frame, file: 'characters/si/vulkan/frame.bin' } } : entry] });
      write(`${pkg}/character.json`, { id: 'si', components: { render: { native_bundle: { ...bundle, file: 'runtime/bundle.json' } } } });
    };
    write('current.json', { schema: 'endfield-character-library/v1', characters: [{ id: 'si', definition: { file: `${pkg}/character.json` } }] });
    define(true);
    const got = loadMotionLibrary(join(dir, 'current.json'), 'si', 'windows')!;
    assert.equal(got.bundle, join(dir, pkg, 'runtime', 'characters', 'si'));
    assert.equal(got.sha256, frame.sha256);
    assert.deepEqual(got.clips, [{ clip: 'A_idle', actionID: null }]);
    define(false);
    assert.throws(() => loadMotionLibrary(join(dir, 'current.json'), 'si', 'windows'), /motion_vulkan_frame/);
    assert.equal(loadMotionLibrary(join(dir, 'current.json'), 'si')!.sha256.length, 64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sender = { mainFrame: true, origin: ORIGIN };
const call = (preview: PreviewHost | null, op: string, args: unknown[] = []) =>
  handle('main', sender, { op, args }, new Map(Object.entries(previewOps({ preview } as unknown as OpsContext))));

test('without a preview host (Windows) the seven ops answer not_implemented, after the sequence and view argument checks', async () => {
  for (const [op, args] of [['avatar.preview.show', [{ x: 0, y: 0, w: 10, h: 10 }]], ['avatar.preview.hide', []],
    ['avatar.preview.sequence', [{ clips: ['a'], blend_s: [] }]], ['avatar.preview.onProgress', [1]],
    ['avatar.preview.view', [{ turn: 0, zoom: 1 }]], ['avatar.preview.control', [{ op: 'pause' }]], ['avatar.preview.onPosition', [1]]] as const) {
    assert.deepEqual(await call(null, op, [...args]), { ok: false, error: { code: 'not_implemented', detail: op } }, op);
  }
  assert.equal(((await call(null, 'avatar.preview.sequence', [{ clips: [] }])) as { error: { code: string } }).error.code, 'invalid_args');
  assert.equal(((await call(null, 'avatar.preview.view', [{ turn: Number.NaN, zoom: 1 }])) as { error: { code: string } }).error.code, 'invalid_args');
});

test('avatar.preview.view takes finite numbers, clamps the zoom to 0.1–2 and the tilt to ±80, fills the defaults and reaches the host', async () => {
  const views: CameraView[] = [];
  const host: PreviewHost = { show: async () => true, hide: () => {}, sequence: async () => {}, progress: new PushSource('progress'),
    view: (v) => { views.push(v); }, control: () => {}, position: new PushSource('position'), facial: async () => true,
    playGenerated: async () => true, packagesChanged: () => {} };
  assert.deepEqual(await call(host, 'avatar.preview.view', [{ turn: 725.5, tilt: 12, zoom: 0.6, pan: [0.1, -0.3], frame: [0.28, 0, 0.44, 1] }]),
    { ok: true, value: null });
  await call(host, 'avatar.preview.view', [{ turn: -30, zoom: 0.01, tilt: -95 }]);
  await call(host, 'avatar.preview.view', [{ turn: 0, zoom: 4, tilt: 200, frame: [0, 0, 1, 1] }]);
  const bad = [{ turn: Number.NaN, zoom: 1 }, { turn: 0, zoom: Number.NaN }, { turn: Number.POSITIVE_INFINITY, zoom: 1 },
    { turn: 0, zoom: Number.NEGATIVE_INFINITY }, { turn: '0', zoom: 1 }, { turn: 0 }, { zoom: 1 }, null, 'view', [0, 1],
    { turn: 0, zoom: 1, tilt: Number.NaN }, { turn: 0, zoom: 1, tilt: '5' }, { turn: 0, zoom: 1, pan: [0] }, { turn: 0, zoom: 1, pan: [0, Number.NaN] },
    { turn: 0, zoom: 1, pan: { x: 0, y: 0 } }, { turn: 0, zoom: 1, frame: [0, 0, 1] }, { turn: 0, zoom: 1, frame: [-0.1, 0, 0.5, 1] },
    { turn: 0, zoom: 1, frame: [0.6, 0, 0.5, 1] }, { turn: 0, zoom: 1, frame: [0, 0.2, 1, 0.9] }, { turn: 0, zoom: 1, frame: [0, 0, 0, 1] },
    { turn: 0, zoom: 1, frame: [0, 0, 1, Number.POSITIVE_INFINITY] }];
  for (const value of bad) {
    const r = await call(host, 'avatar.preview.view', [value]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(value));
  }
  assert.deepEqual(views, [
    { turn: 725.5, tilt: 12, zoom: 0.6, pan: [0.1, -0.3], frame: [0.28, 0, 0.44, 1] },
    { turn: -30, tilt: -80, zoom: 0.1, pan: [0, 0], frame: [0, 0, 1, 1] },
    { turn: 0, tilt: 80, zoom: 2, pan: [0, 0], frame: [0, 0, 1, 1] },
  ]);
});

test('the ops check their arguments and reach the preview host', async () => {
  const shown: unknown[][] = [], sequences: unknown[][] = [];
  let hides = 0;
  const host: PreviewHost = {
    show: async (rect, action, loop, revision) => {
      shown.push([rect, action, loop, revision]);
      if (action === 'broken') throw new BridgeFailure('failed', '没画出来');
      return true;
    },
    hide: () => { hides += 1; },
    progress: new PushSource('progress'),
    sequence: async (clips, blends) => {
      if (clips[0] === 'old') throw new BridgeFailure('unavailable', 'no live preview');
      sequences.push([clips, blends]);
    },
    view: () => {},
    control: () => {},
    position: new PushSource('position'),
    facial: async () => true,
    playGenerated: async () => true,
    packagesChanged: () => {},
  };
  const rect = { x: 10, y: 20.5, w: 300, h: 400 };
  assert.deepEqual(await call(host, 'avatar.preview.show', [rect]), { ok: true, value: true });
  await call(host, 'avatar.preview.show', [{ ...rect, action: 'wave', request: 4 }]);
  await call(host, 'avatar.preview.show', [{ ...rect, action: null, request: 4 }]);
  await call(host, 'avatar.preview.show', [{ ...rect, action: 'wave', request: 4, loop: true }]);
  assert.deepEqual(await call(host, 'avatar.preview.show', [{ ...rect, action: 'broken', request: 4, loop: false }]),
    { ok: false, error: { code: 'failed', detail: '没画出来' } });
  const bad = ['rect', { x: 0, y: 0, w: 0, h: 10 }, { x: '0', y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: Number.NaN },
    { x: true, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10, action: '' }, { x: 0, y: 0, w: 10, h: 10, action: 3 },
    { x: 0, y: 0, w: 10, h: 10, loop: 'yes' }, { x: 0, y: 0, w: 10, h: 10, loop: 1 }, { x: 0, y: 0, w: 10, h: 10, request: -1 }];
  for (const value of bad) {
    const r = await call(host, 'avatar.preview.show', [value]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(value));
  }
  assert.deepEqual(shown.map((s) => s[0]), Array(5).fill(rect));
  assert.deepEqual(shown.map((s) => s[1]), [null, 'wave', null, 'wave', 'broken']);
  assert.deepEqual(shown.map((s) => s[2]), [false, false, false, true, false]);
  assert.deepEqual(shown.map((s) => s[3]), [0, 4, 4, 4, 4]);
  assert.deepEqual(await call(host, 'avatar.preview.hide'), { ok: true, value: null });
  assert.equal(hides, 1);
  assert.deepEqual(await call(host, 'avatar.preview.sequence', [{ clips: ['a', 'b'], blend_s: [0.25] }]), { ok: true, value: true });
  await call(host, 'avatar.preview.sequence', [{ clips: ['c'.repeat(128)], blend_s: [] }]);
  await call(host, 'avatar.preview.sequence', [{ clips: Array(32).fill('a'), blend_s: Array(31).fill(2) }]);
  const badSequences = ['a', { clips: [], blend_s: [] }, { clips: Array(33).fill('a'), blend_s: Array(32).fill(0) }, { clips: ['a', ''], blend_s: [0] },
    { clips: ['c'.repeat(129)], blend_s: [] }, { clips: ['a', 1], blend_s: [0] }, { clips: ['a', 'b'], blend_s: [] }, { clips: ['a'], blend_s: [0] },
    { clips: ['a', 'b'], blend_s: [2.5] }, { clips: ['a', 'b'], blend_s: [-0.1] }, { clips: ['a', 'b'], blend_s: [true] }, { clips: ['a'] }];
  for (const value of badSequences) {
    const r = await call(host, 'avatar.preview.sequence', [value]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(value));
  }
  assert.equal(sequences.length, 3);
  assert.deepEqual(await call(host, 'avatar.preview.sequence', [{ clips: ['old'], blend_s: [] }]),
    { ok: false, error: { code: 'unavailable', detail: 'no live preview' } });
});

test('avatar.preview.show takes stage with an action; avatar.preview.control checks its op and reaches the host; onPosition pushes', async () => {
  const shown: unknown[][] = [], controls: StageControl[] = [];
  const position = new PushSource('position');
  const host: PreviewHost = { show: async (...a) => { shown.push(a); return true; }, hide: () => {}, sequence: async () => {},
    progress: new PushSource('progress'), view: () => {}, control: (c) => { controls.push(c); }, position, facial: async () => true,
    playGenerated: async () => true, packagesChanged: () => {} };
  const rect = { x: 0, y: 0, w: 10, h: 10 };
  assert.deepEqual(await call(host, 'avatar.preview.show', [{ ...rect, action: 'mmd_a', stage: true, request: 2 }]), { ok: true, value: true });
  await call(host, 'avatar.preview.show', [{ ...rect, action: 'mmd_a', stage: false }]);
  await call(host, 'avatar.preview.show', [{ ...rect, action: 'mmd_a' }]);
  for (const value of [{ ...rect, stage: true }, { ...rect, action: null, stage: true }, { ...rect, action: 'mmd_a', stage: 'yes' }]) {
    const r = await call(host, 'avatar.preview.show', [value]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(value));
  }
  assert.deepEqual(shown.map((s) => [s[1], s[4]]), [['mmd_a', true], ['mmd_a', false], ['mmd_a', false]]);
  for (const c of [{ op: 'pause' }, { op: 'resume' }, { op: 'seek', at: 4.5 }]) {
    assert.deepEqual(await call(host, 'avatar.preview.control', [c]), { ok: true, value: null });
  }
  for (const value of [{ op: 'seek' }, { op: 'seek', at: Number.NaN }, { op: 'seek', at: '1' }, { op: 'stop' }, null, 'pause']) {
    const r = await call(host, 'avatar.preview.control', [value]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(value));
  }
  assert.deepEqual(controls, [{ op: 'pause' }, { op: 'resume' }, { op: 'seek', at: 4.5 }]);
  const pushed: unknown[] = [];
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'avatar.preview.onPosition' && kind === 'event') pushed.push(JSON.parse(payload!.data));
  });
  const ops = new Map(Object.entries(previewOps({ preview: host } as unknown as OpsContext)));
  assert.deepEqual(await handle('main', sender, { op: 'avatar.preview.onPosition', args: [1] }, ops, page), { ok: true, value: null });
  position.send({ t: 1.5, duration: 12.5, playing: true, action: 'mmd_a' });
  position.send(null);
  assert.deepEqual(pushed, [{ t: 1.5, duration: 12.5, playing: true, action: 'mmd_a' }, null]);
});

test('her hidden layers go to the service as hidden_layers, and showing them all again is another load', async () => {
  let hidden: string[] = ['coat'];
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null, hiddenLayers: hidden }), library: async () => library });
  const rect = { x: 0, y: 0, w: 10, h: 10 };
  await c.show(rect, null, false, 0);
  assert.deepEqual(view.loads.at(-1)?.hiddenLayers, ['coat']);
  hidden = [];
  await c.show(rect, null, false, 0);
  assert.equal(view.loads.at(-1)?.hiddenLayers, undefined);
  const { s, transport } = session();
  s.load(selection({ hiddenLayers: ['coat', 'gloves'] })).catch(() => {});
  assert.deepEqual(transport.sent.at(-1)?.hidden_layers, ['coat', 'gloves']);
  s.disconnect();
});

test('avatar.preview.onProgress pushes the view\'s progress through the controller to the page', async () => {
  const view = new FakeView();
  const preview = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const pushed: unknown[] = [];
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'avatar.preview.onProgress' && kind === 'event') pushed.push(JSON.parse(payload!.data));
  });
  const ops = new Map(Object.entries(previewOps({ preview } as unknown as OpsContext)));
  assert.deepEqual(await handle('main', sender, { op: 'avatar.preview.onProgress', args: [1] }, ops, page), { ok: true, value: null });
  view.progress.send({ fraction: 0.6 });
  view.progress.send(null);
  assert.deepEqual(pushed, [{ fraction: 0.6 }, null]);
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

test('a view the page sends before the window has a preview reaches the service once the first show attaches it', async () => {
  const transport = new FakeTransport();
  const { WindowPreview } = await withElectron<typeof import('../src/main/preview/window.ts')>(
    { screen: { getDisplayMatching: () => ({ scaleFactor: 2 }) }, sharedTexture: {} }, '../src/main/preview/window.ts');
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, on() {}, getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getContentSize: () => [800, 600], webContents: { send() {}, on() {}, getZoomFactor: () => 1 } };
  const addon = Object.assign(transport, { rendezvous: () => 'test.preview.1', setPreventsActivation: () => true });
  const wp = new WindowPreview({ addon: addon as never, service: addon.rendezvous(), platform: 'mac', window: () => win as never, log: () => {} });
  const v: CameraView = { turn: 20, tilt: 0, zoom: 0.8, pan: [0, 0], frame: [0.3, 0, 0.4, 1] };
  wp.view(v);
  wp.place({ x: 0, y: 0, w: 300, h: 400 });
  void wp.load(selection()).catch(() => {});
  await settle();
  assert.deepEqual(transport.sent[0], { op: 'view', ...v });
  assert.equal(transport.sent[1]?.op, 'load');
});

test('the window logs each page show and hide and each change of on screen with its cause, and pauses to match', async () => {
  const transport = new FakeTransport();
  const { WindowPreview } = await withElectron<typeof import('../src/main/preview/window.ts')>(
    { screen: { getDisplayMatching: () => ({ scaleFactor: 1.75 }) }, sharedTexture: {} }, '../src/main/preview/window.ts');
  const events = new Map<string, () => void>();
  let minimized = false;
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => minimized, on: (e: string, fn: () => void) => events.set(e, fn),
    getBounds: () => ({ x: 0, y: 0, width: 1385, height: 770 }), getContentSize: () => [1385, 731],
    webContents: { send() {}, on() {}, getZoomFactor: () => 1 } };
  const addon = Object.assign(transport, { rendezvous: () => 'test.preview.1' });
  const logs: string[] = [];
  const wp = new WindowPreview({ addon: addon as never, service: addon.rendezvous(), platform: 'windows', window: () => win as never, log: (l) => logs.push(l) });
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
  assert.deepEqual(logs, ['character preview page show at 0,0 1385x686 in content 1385x731', 'character preview on screen',
    'character preview off screen: window minimized', 'character preview on screen', 'character preview page hide',
    'character preview off screen: not placed']);
  events.get('closed')!();
});

test('the preload sizes its canvas to the frame, keeps the drawn frame across a new place, and drops it on preview:hide', async () => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const clears: number[][] = [];
  const draws: number[][] = [];
  let receive: (e: unknown) => Promise<void> = async () => {};
  const canvas = { id: '', hidden: true, width: 300, height: 150, style: { cssText: '' }, parentElement: null as unknown,
    getContext: () => ({ clearRect: (...a: number[]) => clears.push(a), drawImage: (_f: unknown, ...a: number[]) => draws.push(a) }) };
  const root = { appendChild: (c: { parentElement: unknown }) => { c.parentElement = root; } };
  Object.assign(globalThis, { devicePixelRatio: 2, document: { createElement: () => canvas, querySelector: () => null, documentElement: root } });
  await withElectron({
    ipcRenderer: { sendSync: () => ({ surface: 'main' }), on: (channel: string, fn: (...args: unknown[]) => void) => handlers.set(channel, fn) },
    contextBridge: { executeInMainWorld() {} }, sharedTexture: { setSharedTextureReceiver(fn: typeof receive) { receive = fn; } }, webUtils: {},
  }, '../src/preload/index.ts');
  const frame = (w: number, h: number) => receive({ importedSharedTexture: { release() {},
    getVideoFrame: () => ({ displayWidth: w, displayHeight: h, close() {} }) } });
  handlers.get(PREVIEW_PLACE)!({}, { x: 0, y: 0, w: 300, h: 400 });
  assert.equal(canvas.hidden, false);
  await frame(480, 576);
  assert.deepEqual([canvas.width, canvas.height, draws], [480, 576, [[0, 0, 480, 576]]]);
  // A resize places again: setting the canvas's size would clear her until the next frame.
  handlers.get(PREVIEW_PLACE)!({}, { x: 0, y: 0, w: 320, h: 400 });
  assert.deepEqual([canvas.width, canvas.height, clears], [480, 576, []]);
  assert.match(canvas.style.cssText, /object-fit:contain/);
  handlers.get(PREVIEW_HIDE)!({});
  assert.equal(canvas.hidden, true);
  assert.deepEqual(clears, [[0, 0, 480, 576]]);
});

test('a load with a generated clip sends its meta and keys files, without the take', () => {
  const { s, transport } = session();
  s.load(selection({ generated: { meta: '/tmp/g/meta.json', keys: '/tmp/g/keys.bin', take: 3 } })).catch(() => {});
  const load = transport.sent.find((m) => m.op === 'load');
  assert.deepEqual(load?.generated, { meta: '/tmp/g/meta.json', keys: '/tmp/g/keys.bin' });
});
