// LiveStream (src/main/stream/live.ts) with a fake helper and a fake agentd: the stream follows the plug-in, agentd's live
// session and the front window readGate allows; frames go to POST /live/frame; slow uploads retain only the latest frame; our stream
// is our own capture. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { type AttentionSample, parseBlacklist } from '../src/common/attention.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { LiveStream, type LiveStreamPorts } from '../src/main/stream/live.ts';
import { type DesktopFrame, FrameHub } from '../src/main/stream/frames.ts';
import { settle } from './wait.ts';

const OWN = 4000;
const ON = { session_id: 'session', capture_id: 'view', on: true, wanted: true, reason: null, ended: null, frame_side: 1280 };
const OFF = { on: false, wanted: false, reason: 'no_session', ended: 'stopped', frame_side: 1280 };
const BOUNDS = { x: 200, y: 120, width: 900, height: 600 };

/** TextEdit's window `windowId` of pid 702 in front, or none. */
function sample(windowId: number | null, o: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: windowId === null ? null : { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId, title: 'notes.txt', urlHost: null },
    frontIncognito: false, mouse: null, idleSeconds: 1, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false,
    cameraActive: false, micActive: false, userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null, frontVideo: null,
    frontGpu: null, screenCaptured: false, screenMode: null, edge: null, frontBounds: null, ...o,
  };
}

const frame = (windowId: number, seq = 1) => ({ seq, window_id: windowId, width: 4, height: 3, bounds: BOUNDS, captured_at: 1.5,
  change_ratio: 0.4, jpeg: `JPEG${seq}`, downscaled: false });

function harness(o: { measurePage?: LiveStreamPorts['measurePage']; frames?: LiveStreamPorts['frames']; panel?: LiveStreamPorts['panel']; changed?: LiveStreamPorts['changed']; enabled?: boolean; state?: Record<string, unknown>;
  review?: Promise<Record<string, unknown>>; notice?: (code: string, request?: { token: string; label: string }) => void } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const frames: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const invalidated: unknown[] = [];
  const h = {
    state: o.state ?? ON as Record<string, unknown>,
    pending: null as Promise<void> | null,
    answers: {} as Record<string, (params: Record<string, unknown>) => FakeAnswer>,
    gets: 0,
    subscribed: 0,
    feed: null as ((e: { event: string; data: string }) => void) | null,
    reload: null as (() => void) | null,
    now: 1_000_000,
    stateStatus: 200, taken: true,
    panel: false, paused: false, text: false, display: "one",
    rules: parseBlacklist({ mode: 'deny', incognito: true, bundle_ids: ['com.secret'] }),
    calls, frames, logs, invalidated, inputs: [] as unknown[],
    ops: () => calls.map(([op]) => op),
    live: (state: Record<string, unknown>) => h.feed?.({ event: 'live', data: JSON.stringify(state) }),
  };
  const stream = new LiveStream({
    measurePage: o.measurePage ?? (() => undefined), frames: o.frames, panel: o.panel ?? (() => {}), changed: o.changed ?? (() => {}),
    panelFocused: () => h.panel, notice: o.notice ?? (() => {}), pixels: () => null,
    allowText: () => h.text,
    windowScreen: () => h.display,
    helper: { request: async (op, params = {}) => {
      calls.push([op, params]);
      const answer = h.answers[op];
      if (answer) return answer(params);
      if (op === 'input.watch') return { ok: true, result: { watching: params.enabled === true } };
      if (op === 'attention.sample') return { ok: true, result: { focus_clear: true, locked: false, secure_input: false } };
      return op === 'stream.start' ? { ok: true, result: { window_id: params.window_id, capturer_pid: 99, replaced: false } }
        : { ok: true, result: { stopped: true } };
    } },
    agentd: { json: async (method, path, body) => {
      if (method === 'GET' && path === '/live/state') {
        h.gets += 1;
        return { status: h.stateStatus, body: h.state };
      }
      if (method === 'POST' && path === '/live/frame') {
        frames.push(body as Record<string, unknown>);
        await h.pending;
        return { status: 200, body: { taken: h.taken } };
      }
      if (method === 'POST' && path === '/live/input') {
        h.inputs.push(body);
        if ((body as { phase: string }).phase === 'panel' && o.review) return { status: 200, body: await o.review };
        return { status: 200, body: { ok: true } };
      }
      if (method === 'POST' && path === '/live/invalidate') {
        invalidated.push(body);
        return { status: 200, body: { ok: true } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    } },
    feed: (onEvent, onReload) => {
      h.subscribed += 1;
      h.feed = onEvent;
      h.reload = onReload;
      return () => { h.subscribed -= 1; h.feed = h.reload = null; };
    },
    enabled: () => o.enabled ?? true,
    blacklist: () => h.rules,
    ownPids: () => [OWN],
    paused: () => h.paused,
    now: () => h.now,
    log: (line) => logs.push(line),
  });
  return { h, stream };
}

/** agentd and the helper up, TextEdit 640 in front, the session on: the stream runs on 640. */
async function streaming(o: Parameters<typeof harness>[0] = {}) {
  const { h, stream } = harness(o);
  stream.helper(true);
  stream.agentd(true);
  await settle(5);
  stream.sampled(sample(640));
  await settle(5);
  return { h, stream };
}

test('table recognition requires text consent and the exact shared frame, never a new capture', async () => {
  const { h, stream } = await streaming();
  const read = (seq: number, token: string) => h.feed?.({ event: 'live.read', data: JSON.stringify({ session_id: 'session', seq, token }) });
  const line = { text: 'Amount', bounds: { x: .1, y: .1, width: .3, height: .1 } };
  h.answers['ocr.recognize'] = () => ({ ok: true, result: { lines: [{ ...line, confidence: .9 }] } });
  stream.event('stream.frame', frame(640, 2));
  await settle(5);
  const seq = Number(h.frames.at(-1)?.seq);
  read(seq, 'off');
  await settle(5);
  assert.equal(h.ops().includes('ocr.recognize'), false);
  h.text = true;
  read(seq, 'one');
  read(seq, 'one');
  await settle(5);
  assert.deepEqual(h.calls.filter(([op]) => op === 'ocr.recognize'), [
    ['ocr.recognize', { image: { format: 'jpeg', width: 4, height: 3, data: 'JPEG2' } }],
  ]);
  assert.deepEqual(h.inputs.at(-1), { session_id: 'session', mode: 'auto', phase: 'evidence', seq, token: 'one', lines: [line] });
  h.answers['ocr.recognize'] = () => {
    stream.sampled(sample(641));
    return { ok: true, result: { lines: [line] } };
  };
  read(seq, 'late');
  await settle();
  stream.sampled(sample(641));
  await settle(5);
  assert.equal(JSON.stringify(h.inputs).includes('late'), false);
  read(seq, 'retired');
  await settle(5);
  assert.equal(h.ops().filter(op => op === 'ocr.recognize').length, 2);
  assert.equal(JSON.stringify(h.logs).includes('Amount'), false);
  stream.agentd(false);
});

test('page color sampling only has the accepted view until the user changes windows or ends sharing', async () => {
  const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
  stream.event('stream.frame', frame(640));
  await settle(5);
  assert.equal(stream.pageSurface()?.picture.data, 'JPEG1');
  stream.sampled(sample(641));
  assert.equal(stream.pageSurface(), null);
  await settle(5);
  stream.event('stream.frame', frame(641, 2));
  await settle(5);
  assert.equal(stream.pageSurface()?.target?.windowId, 641);
  h.live(OFF);
  assert.equal(stream.pageSurface(), null);
  h.live({ ...ON, session_id: 'game' });
  await settle(5);
  stream.event('stream.frame', frame(641, 3));
  await settle(5);
  assert.equal(stream.pageSurface(), null);
  stream.agentd(false);
});

test('keys and clicks in this app\'s own windows neither nudge nor revoke the active turn; input elsewhere still does', async () => {
  const { h, stream } = await streaming();
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one', label: 'confirm' }) });
  for (const data of [{ kind: 'key' }, { kind: 'mouse_down' }, { kind: 'scroll' }, { kind: 'move', motion: 'nudge' }, { kind: 'move', motion: 'continuous' }]) {
    stream.event('input.activity', { ...data, own: true });
  }
  assert.deepEqual(h.inputs, []);
  stream.event('input.activity', { kind: 'key', own: false });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'one', input: 'key' }]);
  stream.agentd(false);
});

test('Escape pressed twice within 400 ms elsewhere stops her as the bar\'s stop does; once, too slow or our own does not', async () => {
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true } });
  const acting = (token: string) =>
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token }) });
  const escape = (at: number, own = false) => stream.event('input.activity', { kind: 'key', own, key: 'escape', at });
  acting('one');
  await settle();
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, p]) => p), [{ enabled: true, escape: true }]);
  escape(10);
  assert.deepEqual(h.inputs.filter(i => (i as { phase: string }).phase !== 'armed'), []);
  escape(10.5);
  escape(10.2, true);
  escape(10.95);
  assert.deepEqual(h.inputs.filter(i => (i as { phase: string }).phase !== 'armed'), []);
  escape(11.3);
  assert.deepEqual(h.inputs.filter(i => (i as { phase: string }).phase !== 'armed'),
    [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'one' }]);
  escape(11.4);
  assert.equal(h.inputs.filter(i => (i as { phase: string }).phase === 'interrupt').length, 1);
  acting('two');
  escape(12);
  acting('three');
  escape(12.1);
  assert.equal(h.inputs.filter(i => (i as { phase: string }).phase === 'interrupt').length, 1);
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'interrupted' }) });
  await settle();
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, p]) => p).slice(1),
    [{ enabled: true, escape: false }, { enabled: false }]);
  stream.agentd(false);
});

test('dictation binds only the foreground caret and never needs the document tree for an empty selection', async () => {
  const { h, stream } = await streaming({ state: { ...ON, capture_id: undefined, watch_input: true } });
  stream.sampled(sample(640, { frontBounds: BOUNDS }));
  let offset = 8;
  h.answers['ax.focused'] = params => {
    assert.deepEqual(params, { pid: 702, check_selection: true });
    return { ok: true, result: { focus: { pid: 702, frame: BOUNDS, element_key: 'private-key', editable: true,
      caret_offset: offset, selection_empty: true } } };
  };
  const first = await stream.draftTarget();
  assert.equal(first?.pid, 702);
  assert.deepEqual(await stream.draftTarget(), first);
  assert.doesNotMatch(JSON.stringify(first), /notes\.txt|private-key/);
  offset++;
  assert.notDeepEqual(await stream.draftTarget(), first);
  stream.sampled(sample(640, { frontBounds: BOUNDS, secureInput: true }));
  assert.equal(await stream.draftTarget(), null);
  assert.deepEqual(h.ops(), ['ax.focused', 'ax.focused', 'ax.focused']);
  stream.agentd(false);
});

test('physical input can revoke pending dictation before routing, without showing an action', async () => {
  const shown: string[] = [];
  const { h, stream } = await streaming({ notice: code => shown.push(code) });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'transcribing', token: 'voice' }) });
  stream.event('input.activity', { kind: 'key' });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'voice' }]);
  assert.deepEqual(shown, []);
  stream.agentd(false);
});

test('the panel can stop the current action before a hint arrives and after reconnecting', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'acting', token: 'two', hint: 'Saving' }),
    notice: (code, request) => shown.push([code, request]) });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one' }) });
  h.state = { ...ON, panel_pending: true };
  h.reload!();
  await settle(8);
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'interrupted' }) });
  assert.deepEqual(shown, [['acting', { token: 'one', label: '' }], ['acting', { token: 'two', label: 'Saving' }], ['interrupted', undefined]]);
  stream.agentd(false);
});

test('the answer is fetched only for the current session and never enters the desktop summary', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'answer', token: 'mine', label: 'private reply' }),
    notice: (code, request) => shown.push([code, request]) });
  const finish = (session_id: string) => h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id, code: 'ready', answer: true }) });
  finish('old');
  finish('session');
  await settle(8);
  assert.deepEqual(h.inputs, [{ phase: 'panel', session_id: 'session', mode: 'ask' }]);
  assert.deepEqual(shown, [['answer', { token: 'mine', label: 'private reply' }]]);
  assert.ok(!JSON.stringify(stream.status()).includes('private'));
  stream.agentd(false);
});

test('reconnecting during a review never replays approval or revives withdrawn text', async () => {
  const request = Promise.withResolvers<Record<string, unknown>>(), shown: string[] = [];
  const { h, stream } = await streaming({ review: request.promise, notice: code => shown.push(code) });
  h.state = { ...ON, panel_pending: true };
  h.reload!();
  await settle(8);
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'interrupted' }) });
  request.resolve({ code: 'review', label: 'already revoked', token: 'withdrawn' });
  await settle(8);
  assert.deepEqual(h.inputs, [{ phase: 'panel', session_id: 'session', mode: 'ask' }]);
  assert.deepEqual(shown, ['interrupted']);
  stream.agentd(false);
});

test('same-window browser navigation revokes the previous picture', async () => {
  const { h, stream } = await streaming();
  const tab = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
  stream.sampled(sample(641, { front: tab }));
  await settle(4);
  const count = h.invalidated.length;
  stream.sampled(sample(641, { front: { ...tab, title: 'Other document' } }));
  await settle(4);
  assert.equal(h.invalidated.length, count + 1);
  assert.deepEqual(h.ops().slice(-2), ['stream.stop', 'stream.start']);
  stream.agentd(false);
});

test('the stream starts with the session and the front window, and stops when the session ends or agentd stops', async () => {
  const { h, stream } = harness({ state: OFF });
  stream.helper(true);
  stream.agentd(true);
  await settle(5);
  assert.equal(h.gets, 1, '/live/state is read once at start-up');
  stream.sampled(sample(640));
  await settle(5);
  assert.deepEqual(h.ops(), [], 'no session, no stream');
  h.live(ON);
  await settle(5);
  assert.deepEqual(h.calls, [['stream.start', { pid: 702, window_id: 640, max_side: 1280, max_fps: 30 }]]);
  h.live(OFF);
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.stop']);
  // A feed reconnect after a gap reads the state again.
  h.state = ON;
  h.reload!();
  await settle(5);
  assert.equal(h.gets, 2);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.stop', 'stream.start']);
  stream.agentd(false);
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.stop', 'stream.start', 'stream.stop']);
  assert.equal(h.subscribed, 0, 'the feed subscription ends with agentd');
});

test('each frame of the streamed window goes to POST /live/frame, others and frames after a stop do not', async () => {
  const { h, stream } = await streaming();
  stream.event('stream.frame', frame(640, 7));
  stream.event('stream.frame', frame(641, 8));
  await settle(5);
  assert.deepEqual(h.frames, [{ session_id: 'session', capture_id: 'view', pid: 702, seq: 1, jpeg_base64: 'JPEG7', width: 4, height: 3, window_id: 640, window: BOUNDS, captured_at: 1.5,
    change_ratio: 0.4 }]);
  h.live(OFF);
  await settle(5);
  stream.event('stream.frame', frame(640, 9));
  await settle(5);
  assert.equal(h.frames.length, 1);
});

test('a protected first view rejects this request immediately and cannot follow the next window', async () => {
  const idle = { ...ON, capture_id: undefined, phase: 'waiting' };
  const { h, stream } = await streaming({ state: idle });
  stream.sampled(sample(640, { secureInput: true }));
  h.live({ ...ON, phase: 'readingView' });
  stream.sampled(sample(641));
  await settle(4);
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'blocked' }]);
  assert.ok(!h.ops().includes('stream.start'));
  h.live({ ...ON, capture_id: 'fresh', phase: 'readingView' });
  await settle(4);
  assert.equal(h.ops().filter(op => op === 'stream.start').length, 1);
  stream.agentd(false);
});

test('a first view in a browser whose private state is unknown rejects this request and cannot follow the next window', async () => {
  const idle = { ...ON, capture_id: undefined, phase: 'waiting' };
  const { h, stream } = await streaming({ state: idle });
  const browser = { ...sample(640).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: null };
  stream.sampled(sample(640, { front: browser, frontIncognito: null }));
  h.live({ ...ON, phase: 'readingView' });
  stream.sampled(sample(641));
  await settle(4);
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'blocked' }]);
  assert.ok(!h.ops().includes('stream.start'));
  stream.agentd(false);
});

test('a reviewed lookup never starts the whole desktop or an unrelated foreground window', async () => {
  const idle = { ...ON, scope: 'desktop', capture_id: undefined };
  const { h, stream } = await streaming({ state: idle, frames: {
    share: () => { throw new Error('not the reviewed window'); }, windowVideo: () => { throw new Error('unused'); },
  } });
  const capture_source = createHash('sha256').update('queryhost:www.google.com').digest('hex');
  h.live({ ...idle, capture_id: 'query', capture_source });
  const browser = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'other.example' };
  stream.sampled(sample(641, { front: browser }));
  assert.equal(h.ops().includes('stream.start'), false);
  browser.urlHost = 'www.google.com';
  stream.sampled(sample(641, { front: browser, frontIncognito: true }));
  assert.equal(h.ops().includes('stream.start'), false);
  stream.sampled(sample(641, { front: browser }));
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: false, url_host: 'www.google.com', window_id: browser.windowId } });
  stream.event('stream.frame', frame(641));
  await settle(8);
  assert.deepEqual(h.frames.map(f => f.window_id), [641]);
  stream.sampled(sample(640));
  assert.equal(h.invalidated.length, 1);
  assert.equal(h.calls.filter(([op]) => op === 'stream.start').length, 1);
  stream.agentd(false);
});

test('an open session takes no pixels until requested and releases the track before the next turn', async () => {
  const idle = { ...ON, capture_id: undefined, watch_input: true };
  const { h, stream } = await streaming({ state: idle });
  stream.event('stream.frame', frame(640));
  assert.equal(h.frames.length, 0);
  assert.ok(!h.calls.some(([op]) => op === 'stream.start' || op === 'input.watch'));
  h.live({ ...idle, capture_id: 'first' });
  stream.event('stream.frame', frame(640));
  await settle(5);
  h.live(idle);
  stream.event('stream.frame', frame(640, 2));
  await settle(5);
  assert.deepEqual(h.frames.map(f => f.capture_id), ['first']);
  assert.equal(h.invalidated.length, 0);
  assert.deepEqual(h.calls.filter(([op]) => op.startsWith('stream.')).map(([op]) => op), ['stream.start', 'stream.stop']);
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch'), []);
  h.live({ ...idle, capture_id: 'second' });
  stream.event('stream.frame', frame(640, 3));
  await settle(5);
  assert.deepEqual(h.frames.map(f => f.capture_id), ['first', 'second']);
  stream.agentd(false);
});

test('switch, screen lock and reconnect invalidate old work even during an upload', async () => {
  const { h, stream } = await streaming();
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  stream.event('stream.frame', frame(640, 1));
  stream.event('stream.frame', frame(640, 2));
  await settle();
  stream.sampled(sample(641));
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 2 }]);
  stream.event('stream.frame', frame(641, 3));
  await settle();
  stream.sampled(sample(641, { locked: true }));
  assert.deepEqual(h.invalidated.at(-1), { session_id: 'session', capture_id: 'view', seq: 4 });
  h.live({ ...ON, session_id: 'fresh' });
  stream.sampled(sample(641));
  stream.event('stream.frame', frame(641, 4));
  gate.resolve();
  await settle(5);
  assert.deepEqual(h.frames.map((f) => f.jpeg_base64), ['JPEG1', 'JPEG3', 'JPEG4']);
  assert.equal(h.frames.at(-1)?.session_id, 'fresh');
});

test('a fatal desktop track closes the panel and watcher without reviving on a late feed event', async () => {
  const panels: (string | null)[] = [];
  let fail!: (reason: string) => void;
  const state = { ...ON, receiving: true, scope: 'desktop', watch_input: true };
  const { stream, h } = await streaming({ state, panel: id => panels.push(id), frames: {
    share: (_fps, _side, _send, failed) => { fail = failed; return () => {}; },
    windowVideo: () => { throw new Error('unused'); },
  } });
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'readingView', token: 'early', monitor: true }) });
  fail('unexpected private details');
  await settle(4);
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'capture_failed' }]);
  assert.equal(stream.status().ended, 'capture_failed');
  assert.equal(stream.status().receiving, false);
  assert.deepEqual(panels, ['session', null]);
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, args]) => args.enabled), [true, true, false]);
  h.live(state);
  assert.equal(stream.status().on, false);
  h.live({ ...state, session_id: 'next' });
  assert.equal(stream.status().on, true);
  assert.equal(panels.at(-1), 'next');
});

test('a lost connection keeps only the entry while manual end and permission loss close the panel', async () => {
  for (const reason of ['connection_failed', 'connection_lost', 'permission_denied', 'stopped', 'idle', 'expired']) {
    const standby: boolean[] = [];
    const { stream, h } = await streaming({ panel: (id, _, keep) => { if (!id) standby.push(!!keep); } });
    h.live({ ...OFF, ended: reason });
    h.live({ ...OFF, ended: reason });
    stream.event('stream.frame', frame(640));
    await settle(5);
    assert.deepEqual(standby, [['connection_failed', 'connection_lost'].includes(reason)]);
    assert.equal(stream.status().on, false);
    assert.equal(stream.status().phase, reason === 'stopped' ? 'stopped' : 'failed', 'an idle panel no longer ends its session');
    assert.equal(h.frames.length, 0);
    assert.deepEqual(h.inputs, []);
    stream.agentd(false);
  }
});

test('a dormant or waking session stays on with its panel and draws no pixels', async () => {
  const panels: (string | null)[] = [], phases: string[] = [];
  const { stream, h } = await streaming({ state: { ...ON, receiving: true }, panel: id => panels.push(id), changed: s => phases.push(s.phase) });
  const { capture_id: _, ...released } = ON;
  h.live({ ...released, phase: 'dormant', dormant: true });
  assert.deepEqual(stream.status(), { on: true, receiving: false, scope: 'window', phase: 'dormant', pending: 0,
    ended: null, video: false, fps: 30 });
  stream.event('stream.frame', frame(640));
  h.live({ ...released, phase: 'waking' });
  assert.equal(stream.status().phase, 'waking');
  h.live({ ...released, phase: 'waiting' });
  await settle(5);
  assert.deepEqual(panels, ['session']);
  assert.deepEqual(phases, ['sharing', 'dormant', 'waking', 'waiting']);
  assert.equal(h.frames.length, 0);
});

test('a session reconnecting its model connection stays on with its panel', async () => {
  const panels: (string | null)[] = [], phases: string[] = [];
  const { stream, h } = await streaming({ state: { ...ON, receiving: true }, panel: id => panels.push(id), changed: s => phases.push(s.phase) });
  h.live({ ...ON, receiving: true, phase: 'reconnecting' });
  assert.equal(stream.status().phase, 'reconnecting');
  assert.equal(stream.status().on, true);
  h.live({ ...ON, receiving: true });
  await settle(5);
  assert.deepEqual(panels, ['session']);
  assert.deepEqual(phases, ['sharing', 'reconnecting', 'sharing']);
});

const barFocus = (pid = OWN, app = pid): FakeAnswer => ({ ok: true, result: { focus: { pid, role: 'AXTextArea' }, app_pid: app } });

/** An `acting` notice while the panel is focused (`panel`) and the helper answers `answers`: the inputs posted, whether
 *  the view was invalidated and whether the stream stopped. */
async function actingWith(panel: boolean, answers: Record<string, (params: Record<string, unknown>) => FakeAnswer>) {
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true } });
  const invalidated = h.invalidated.length;
  h.panel = panel;
  Object.assign(h.answers, answers);
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one' }) });
  await settle();
  const seen = { inputs: [...h.inputs], invalidated: h.invalidated.length > invalidated, stopped: h.ops().includes('stream.stop') };
  stream.agentd(false);
  return seen;
}

test('an acting notice is not armed and drops the view under secure input, an unverified bar focus or an unclear focus', async () => {
  const signals = (o: Record<string, unknown>) => (): FakeAnswer => ({ ok: true, result: { focus_clear: true, locked: false, secure_input: false, ...o } });
  const cases: [boolean, Record<string, () => FakeAnswer>][] = [
    [true, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ secure_input: true }) }],
    [true, { 'ax.focused': () => barFocus(702) }],
    // The app and its focused element are two reads: both must be this app.
    [true, { 'ax.focused': () => barFocus(702, OWN) }],
    [true, { 'ax.focused': () => barFocus(OWN, 702) }],
    [true, { 'ax.focused': () => ({ ok: false, error: { code: 'timeout', message: '' } }) }],
    [true, { 'ax.focused': () => ({ ok: true, result: { focus: null, app_pid: OWN } }) }],
    [false, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ focus_clear: false }) }],
  ];
  for (const [panel, answers] of cases) {
    assert.deepEqual(await actingWith(panel, answers), { inputs: [], invalidated: true, stopped: true }, JSON.stringify(answers));
  }
});

test('a browser window sends no frame while the bar holds the focus: a page change on the same host cannot be seen then', async () => {
  const { h, stream } = await streaming();
  const tab = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
  stream.sampled(sample(641, { front: tab }));
  await settle(5);
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: false, url_host: 'example.com', window_id: tab.windowId } });
  stream.event('stream.frame', frame(641));
  await settle(5);
  assert.equal(h.frames.length, 1);
  h.panel = true;
  h.answers['ax.focused'] = () => barFocus();
  stream.event('stream.frame', frame(641, 2));
  await settle(5);
  assert.equal(h.frames.length, 1);
  assert.ok(!h.ops().includes('stream.stop'));
  h.panel = false;
  stream.event('stream.frame', frame(641, 3));
  await settle(5);
  assert.deepEqual(h.frames.map(f => f.gap), [undefined, true]);
  stream.agentd(false);
});

test('a capture refusal is visible to the session without forwarding native details', async () => {
  const { h, stream } = await streaming();
  h.answers['stream.start'] = () => ({ ok: false, error: { code: 'permission_denied', message: 'private' } });
  stream.sampled(sample(646));
  await settle(5);
  assert.deepEqual(h.invalidated.at(-1), { session_id: 'session', capture_id: 'view', seq: 2, error: 'permission_denied' });
  stream.event('stream.frame', frame(646));
  assert.equal(h.frames.length, 0);
});

test('a machine with no video encoder streams the window as JPEG frames, also when its video stream fails before a frame, and the turn keeps its view; another failure still ends the capture', async () => {
  // `ended`: the start succeeds and the stream ends as failed, which is how the Windows helper finds it has no encoder.
  for (const code of ['no_encoder', 'ended', 'ended after a frame', 'capture_failed']) {
    const closed: number[] = [];
    const { h, stream } = harness({ state: { ...ON, video: true }, frames: {
      share: () => () => {},
      windowVideo: () => ({ image: async () => ({ data: 'DECODED', width: 4, height: 3, at: 0, change: 1 }), close: () => { closed.push(1); } }),
    } });
    h.answers['stream.start'] = (p) => p.video === true && !code.startsWith('ended') ? { ok: false, error: { code, message: 'none' } }
      : { ok: true, result: { window_id: p.window_id, capturer_pid: 99, replaced: false } };
    stream.helper(true);
    stream.agentd(true);
    await settle(5);
    stream.sampled(sample(640));
    await settle(5);
    if (code === 'ended after a frame') stream.event('stream.video', { ...frame(640), avc: 'AVC1' });
    await settle(5);
    if (code.startsWith('ended')) stream.event('stream.ended', { window_id: 640, reason: 'failed' });
    await settle(5);
    const starts = h.calls.filter(([op]) => op === 'stream.start').map(([, p]) => p);
    stream.event('stream.frame', frame(640));
    await settle(5);
    const video = { pid: 702, window_id: 640, max_fps: 30, video: true, max_side: 1280 }, jpeg = { pid: 702, window_id: 640, max_fps: 30, max_side: 1280 };
    if (code === 'no_encoder' || code === 'ended') {
      assert.deepEqual(starts, [video, jpeg], code);
      assert.equal(h.ops().includes('stream.stop'), false);
      assert.deepEqual(h.invalidated, [], `${code}: nothing retires the view of the turn going on`);
      assert.equal(h.frames.at(-1)?.jpeg_base64, 'JPEG1');
      assert.equal(closed.length, 1, 'the decoder of the video start is closed');
    } else if (code === 'ended after a frame') {
      assert.deepEqual(starts, [video, video], 'a stream that gave a video frame had an encoder: it starts again as video');
      assert.equal(h.frames.at(-1)?.jpeg_base64, 'DECODED');
    } else {
      assert.deepEqual(starts, [video]);
      assert.equal(h.ops().at(-1), 'stream.stop');
      assert.deepEqual(h.invalidated.at(-1), { session_id: 'session', capture_id: 'view', seq: 1, error: 'capture_failed' });
      assert.equal(h.frames.length, 0);
    }
    stream.agentd(false);
  }
});

test('a pause between a video start and its no-encoder answer, or its failing before a frame, starts no JPEG stream', async () => {
  for (const code of ['no_encoder', 'ended']) {
    const { h, stream } = harness({ state: { ...ON, video: true }, frames: { share: () => () => {},
      windowVideo: () => ({ image: async () => ({ data: 'DECODED', width: 4, height: 3, at: 0, change: 1 }), close: () => {} }) } });
    const answer = Promise.withResolvers<FakeAnswer>();
    h.answers['stream.start'] = (() => answer.promise) as unknown as () => FakeAnswer;
    stream.helper(true);
    stream.agentd(true);
    await settle(5);
    stream.sampled(sample(640));
    await settle(5);
    // Observation pauses; the next sample, which would stop the stream, has not come yet.
    h.paused = true;
    answer.resolve(code === 'no_encoder' ? { ok: false, error: { code, message: 'none' } }
      : { ok: true, result: { window_id: 640, capturer_pid: 99, replaced: false } });
    await settle(5);
    if (code === 'ended') stream.event('stream.ended', { window_id: 640, reason: 'failed' });
    await settle(5);
    assert.equal(h.calls.filter(([op]) => op === 'stream.start').length, 1, code);
    stream.event('stream.frame', frame(640));
    await settle(5);
    assert.equal(h.frames.length, 0, code);
    stream.agentd(false);
  }
});

test('losing the helper retires a grant even if the supervisor restarts immediately', async () => {
  const { h, stream } = await streaming();
  assert.equal(stream.ownCaptureRecent(), true);
  stream.helper(false);
  h.now += 3000;
  assert.equal(stream.ownCaptureRecent(), false);
  stream.helper(true);
  await settle(5);
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end', mode: 'ask' }]);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.stop']);
  h.live({ ...ON, session_id: 'fresh' });
  await settle();
  assert.equal(h.ops().at(-1), 'stream.start');
});

test('with the plug-in off nothing subscribes, calls the helper or agentd, or logs', async () => {
  const { h, stream } = harness({ enabled: false });
  stream.helper(true);
  stream.agentd(true);
  stream.sampled(sample(640));
  stream.event('stream.frame', frame(640));
  stream.event('stream.ended', { window_id: 640, reason: 'failed' });
  await settle(5);
  assert.equal(h.subscribed, 0);
  assert.deepEqual(h.calls, []);
  assert.equal(h.gets, 0);
  assert.equal(h.frames.length, 0);
  assert.equal(h.invalidated.length, 0);
  assert.deepEqual(h.logs, []);
  assert.equal(stream.ownCaptureRecent(), false);
});

test('an unreadable focus retires pixels, text, and queued uploads even when the heartbeat still allows reading', async () => {
  const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
  stream.event('stream.frame', frame(640));
  await settle();
  assert.ok(stream.pageSurface());
  h.text = true;
  h.answers['attention.sample'] = () => ({ ok: true, result: { locked: false, secure_input: false } });
  stream.event('stream.frame', frame(640, 2));
  stream.event('stream.frame', frame(640, 3));
  await settle();
  assert.deepEqual(h.frames.map(f => f.jpeg_base64), ['JPEG1']);
  assert.equal(stream.pageSurface(), null);
  assert.equal(h.invalidated.length, 1);
  h.feed!({ event: 'live.read', data: JSON.stringify({ session_id: 'session', token: 'one', seq: 1 }) });
  await settle();
  assert.ok(!h.ops().includes('ocr.recognize'));
  stream.agentd(false);
});

test('a browser tab turning private before the next sample is never forwarded', async () => {
  const { h, stream } = await streaming();
  const front = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
  stream.sampled(sample(641, { front }));
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: true, url_host: 'example.com', window_id: front.windowId } });
  stream.event('stream.frame', frame(641));
  await settle();
  assert.equal(h.frames.length, 0);
  assert.equal(h.ops().at(-1), 'stream.stop');
  stream.agentd(false);
});

test('a browser frame goes only by a tab answer that names the streamed window: another window, null or none sends nothing', async () => {
  for (const [named, sent] of [[641, true], [642, false], [null, false], [undefined, false]] as const) {
    const { h, stream } = await streaming();
    const front = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
    stream.sampled(sample(641, { front }));
    await settle(5);
    h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: false, url_host: 'example.com', ...named === undefined ? {} : { window_id: named } } });
    stream.event('stream.frame', frame(641));
    await settle(5);
    assert.equal(h.frames.length, sent ? 1 : 0, `window_id ${named}`);
    assert.equal(h.ops().includes('stream.stop'), !sent, `window_id ${named}`);
    stream.agentd(false);
  }
});

test('late frame acceptance cannot restore a timed-out or revoked view and a policy edit requires fresh consent', async () => {
  const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  stream.event('stream.frame', frame(640));
  await settle();
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'frame_timeout' }) });
  gate.resolve();
  await settle();
  assert.equal(stream.pageSurface(), null);
  stream.event('stream.frame', frame(640, 2));
  await settle();
  assert.equal(stream.pageSurface()?.picture.data, 'JPEG2');
  h.rules = parseBlacklist({ mode: 'deny', bundle_ids: ['com.example.other'] });
  assert.equal(stream.pageSurface(), null);
  stream.sampled(sample(640));
  h.live(ON);
  stream.event('stream.frame', frame(640, 3));
  await settle();
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end', mode: 'ask' }]);
  assert.equal(h.frames.length, 2);
  h.live({ ...ON, session_id: 'new' });
  stream.event('stream.frame', frame(640, 4));
  await settle();
  assert.equal(h.frames.at(-1)?.session_id, 'new');
  stream.layoutChanged();
  assert.deepEqual(h.inputs.at(-1), { session_id: 'new', phase: 'end', mode: 'ask' });
  stream.agentd(false);
});

const ended = (h: { logs: string[] }) => h.logs.filter(l => l.startsWith('collaboration ended: '));

/** A desktop share whose frames the test sends itself; `released` counts the share's releases. */
function desktopShare() {
  const share = { send: null as ((f: DesktopFrame) => Promise<void>) | null, released: 0 };
  const frames: LiveStreamPorts['frames'] = {
    share: (_fps, _side, send) => { share.send = send; return () => { share.released++; }; },
    windowVideo: () => { throw new Error('unused'); },
  };
  return { share, frames };
}

test('a desktop picture whose focus check outlasts its request is not posted under the next request', async () => {
  const { share, frames } = desktopShare();
  const state = { ...ON, receiving: true, scope: 'desktop' };
  const { h, stream } = await streaming({ state, frames });
  const probe = Promise.withResolvers<FakeAnswer>();
  h.panel = true;
  h.answers['ax.focused'] = (() => probe.promise) as unknown as () => FakeAnswer;
  const picture = { data: 'OLD', width: 4, height: 3, at: 1500, change: 0.4 };
  const sent = share.send!({ picture, captureMs: 1, screens: [BOUNDS], bounds: BOUNDS, target: null, left: null });
  await settle();
  h.live({ ...state, capture_id: 'next' });
  await settle();
  probe.resolve(barFocus());
  await sent;
  await settle(5);
  assert.deepEqual(h.frames.filter(f => f.jpeg_base64 === 'OLD').map(f => f.capture_id), []);
  stream.agentd(false);
});

test('an end the bar could not deliver stops the desktop share here and asks agentd to end once more', async () => {
  const { share, frames } = desktopShare();
  const { h, stream } = await streaming({ state: { ...ON, receiving: true, scope: 'desktop' }, frames });
  assert.ok(share.send);
  stream.panelEndFailed();
  await settle(5);
  assert.equal(share.released, 1);
  assert.deepEqual(h.inputs.at(-1), { session_id: 'session', phase: 'end', mode: 'ask' });
  assert.equal(stream.status().receiving, false);
  assert.match(ended(h)[0], /^collaboration ended: cause=panel_end_failed /);
  stream.agentd(false);
});

test('a one-window video collaboration that follows the front window to another keeps the one decoder window', async () => {
  /** `built`: decoder windows the reader made, each on a `sources` after a `dispose` or the first. */
  const reader = { alive: false, built: 0, disposed: 0 };
  const hub = new FrameHub({ reader: {
    sources: async () => { if (!reader.alive) reader.built++; reader.alive = true; },
    read: async () => ({ data: 'DECODED', width: 4, height: 3, at: 0, change: 1 }),
    dispose: () => { reader.alive = false; reader.disposed++; },
  } } as unknown as ConstructorParameters<typeof FrameHub>[0]);
  const { h, stream } = await streaming({ state: { ...ON, video: true }, frames: hub });
  stream.sampled(sample(641));
  await settle(5);
  assert.deepEqual(h.calls.filter(([op]) => op === 'stream.start').map(([, p]) => p.window_id), [640, 641]);
  assert.deepEqual([reader.built, reader.disposed], [1, 0]);
  stream.agentd(false);
  await settle(5);
  assert.equal(reader.disposed, 1, 'the end of the collaboration still closes it');
});
