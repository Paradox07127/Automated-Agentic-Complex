// LiveStream (src/main/stream/live.ts) with a fake helper and a fake agentd: the stream follows the plug-in, agentd's live
// session and the front window readGate allows; frames go to POST /live/frame; slow uploads retain only the latest frame; our stream
// is our own capture. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { appKitY, type AttentionSample, parseBlacklist } from '../src/common/attention.ts';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import { captureHides } from '../src/common/give-way.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { shellAttention } from '../src/main/attention/shell.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { LiveStream, type LiveStreamPorts } from '../src/main/stream/live.ts';
import { measureBars } from '../src/main/stream/bars.ts';
import { FrameChanges } from '../src/main/stream/changes.ts';
import type { DesktopFrame } from '../src/main/stream/frames.ts';
import { settle, until } from './wait.ts';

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
    frontGpu: null, screenCaptured: false, edge: null, frontBounds: null, ...o,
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
    answers: {} as Record<string, (params: Record<string, unknown>) => HelperAnswer>,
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
    measurePage: o.measurePage, frames: o.frames, panel: o.panel, changed: o.changed, panelFocused: () => h.panel,
    notice: o.notice,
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

test('desktop state counts the private card once and only reports receipt from a live, permitted view', async () => {
  const { h, stream } = await streaming();
  assert.equal(stream.status().receiving, false);
  const shown = { ...ON, scope: 'desktop', receiving: true, pending: 1, phase: 'review', usage: { model: 'private' },
    token: 'private', label: 'private', proposal: 'private', session_id: 'private' };
  h.live(shown);
  assert.deepEqual(stream.status(), { on: true, receiving: true, scope: 'desktop', phase: 'review', pending: 1,
    ended: null, video: false, fps: 30 });
  h.live({ ...shown, wanted: false });
  assert.equal(stream.status().pending, 0);
  assert.equal(stream.status().receiving, false);
  h.live({ ...OFF, ended: 'private' });
  assert.equal(stream.status().phase, 'failed');
  assert.equal(JSON.stringify(stream.status()).includes('private'), false);
  stream.stop();
  assert.equal(stream.status().phase, 'idle');
});

test('a unique measured series survives other page chrome but not a tie, a gap or a second chart', () => {
  const pixels = Buffer.alloc(160 * 160 * 4, 240);
  function block(x: number, base: number, w: number, h: number) {
    for (let y = base - h; y < base; y++) {
      for (let i = x; i < x + w; i++) pixels[4 * (y * 160 + i)] = 100;
    }
  }
  const read = () => measureBars(pixels, 160, 160);
  [10, 30, 85, 101].forEach(x => block(x, 18, 12, 14));
  [37, 22, 45, 12, 32].forEach((v, i) => block(15 + i * 24, 72, 16, v));
  assert.deepEqual(read(), [{ x: 15, y: 27, width: 112, height: 45 }, { x: 63, y: 27, width: 16, height: 45 }]);
  [27, 42, 22, 18].forEach((v, i) => block(15 + i * 24, 148, 16, v));
  assert.deepEqual(read(), []);
  pixels.fill(240, 80 * 160 * 4);
  block(15, 72, 16, 45);
  assert.deepEqual(read(), []);
  for (let y = 27; y < 72; y++) pixels.fill(240, 4 * (160 * y + 63), 4 * (160 * y + 79));
  assert.deepEqual(read(), []);
});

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
  stream.stop();
});

test('only measured styles reach a speech-delayed inline note after capture stops', async () => {
  const readings: string[] = [];
  const state = { ...ON, page_text: true };
  const { h, stream } = await streaming({ state, measurePage: (_, surface) => {
    readings.push(surface.picture.data);
    return { style: { paper: '#fafafa' } };
  } });
  stream.event('stream.frame', frame(640));
  await settle(5);
  const prepare = (capture_id: string) => h.feed!({ event: 'live.layout', data: JSON.stringify({
    session_id: 'session', capture_id, window_id: 640, x: 42, y: 18 }) });
  prepare('old');
  prepare('view');
  h.live({ ...state, capture_id: undefined });
  prepare('view');
  assert.equal(stream.pageSurface(), null);
  assert.deepEqual(readings, ['JPEG1']);
  const at = { window_id: 640, rect: { x: 42, y: 18 } };
  assert.equal(stream.takeLayout({ ...at, window_id: 641 }), undefined);
  assert.deepEqual(stream.takeLayout(at), { style: { paper: '#fafafa' } });
  assert.equal(stream.takeLayout(at), undefined);
  stream.stop();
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
  stream.stop();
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
  stream.stop();
});

test('while she acts every later input still goes, with its kind, each kind at most every 100 ms', async () => {
  const { h, stream } = await streaming();
  const notice = (code: string) =>
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code, token: 'one' }) });
  notice('acting');
  const sent = () => h.inputs.map(i => (i as { input?: string }).input);
  stream.event('input.activity', { kind: 'mouse_down' });
  stream.event('input.activity', { kind: 'mouse_up' });
  stream.event('input.activity', { kind: 'mouse_down' });
  stream.event('input.activity', { kind: 'move', motion: 'continuous' });
  stream.event('input.activity', { kind: 'move', motion: 'drag' });
  assert.deepEqual(sent(), ['click', 'move', 'drag']);
  notice('yielding');
  h.now += 60;
  stream.event('input.activity', { kind: 'move', motion: 'continuous' });
  stream.event('input.activity', { kind: 'scroll' });
  h.now += 50;
  stream.event('input.activity', { kind: 'move', motion: 'continuous' });
  stream.event('input.activity', { kind: 'key' });
  assert.deepEqual(sent(), ['click', 'move', 'drag', 'wheel', 'move', 'key']);
  assert.ok(h.inputs.every(i => (i as { token: string }).token === 'one' && (i as { phase: string }).phase === 'interrupt'));
  stream.stop();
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
  stream.stop();
});

test('only sustained motion revokes the active turn, never a panel review or another session', async () => {
  const { h, stream } = await streaming();
  const notice = (code: string, token: string, id = 'session') =>
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: id, code, token, label: 'confirm' }) });
  notice('acting', 'old', 'other-session');
  stream.event('input.activity', { kind: 'key' });
  notice('acting', 'one');
  stream.event('input.activity', { kind: 'mouse_up' });
  stream.event('input.activity', { kind: 'move', motion: 'nudge' });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'nudge', mode: 'act', token: 'one' }]);
  h.inputs.length = 0;
  stream.event('input.activity', { kind: 'move', motion: 'continuous' });
  notice('acting', 'two');
  notice('review', 'check');
  stream.event('input.activity', { kind: 'mouse_down' });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'one', input: 'move' }]);
  stream.stop();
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
  stream.stop();
});

test('first capture allows takeover before an action, while a read-only answer only offers a stop button', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true },
    notice: (code, request) => shown.push([code, request]) });
  const notice = (token: string, monitor: boolean) => h.feed!({ event: 'live.notice',
    data: JSON.stringify({ session_id: 'session', code: 'readingView', token, monitor }) });
  notice('read', false);
  stream.event('input.activity', { kind: 'key' });
  assert.deepEqual(h.inputs, []);
  assert.ok(!h.calls.some(([op]) => op === 'input.watch'));
  notice('edit', true);
  stream.event('input.activity', { kind: 'move', motion: 'nudge' });
  stream.event('input.activity', { kind: 'scroll' });
  await settle();
  assert.deepEqual(h.inputs, ['nudge', 'interrupt'].map(phase => ({ session_id: 'session', phase, mode: 'act', token: 'edit' })));
  assert.deepEqual(shown, ['read', 'edit'].map(token => ['readingView', { token, label: '' }]));
  stream.stop();
});

test('physical input can revoke pending dictation before routing, without showing an action', async () => {
  const shown: string[] = [];
  const { h, stream } = await streaming({ notice: code => shown.push(code) });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'transcribing', token: 'voice' }) });
  stream.event('input.activity', { kind: 'key' });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'voice' }]);
  assert.deepEqual(shown, []);
  stream.stop();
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
  stream.stop();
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
  stream.stop();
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
  stream.stop();
});

test('a live snapshot that overtakes a reconnect recovers the card once without confirming it', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'review', token: 'private', label: 'decision' }),
    notice: (code, request) => shown.push([code, request]) });
  h.reload!();
  h.live({ ...ON, phase: 'review', pending: 1 });
  await settle(8);
  h.live({ ...ON, phase: 'review', pending: 1, receiving: true });
  await settle(8);
  assert.deepEqual(shown, [['review', { token: 'private', label: 'decision' }]]);
  assert.deepEqual(h.inputs, [{ phase: 'panel', session_id: 'session', mode: 'ask' }]);
  assert.equal(stream.status().pending, 1);
  h.live({ ...ON, phase: 'waiting', pending: 0 });
  assert.deepEqual(shown.at(-1), ['ready', undefined]);
  assert.equal(stream.status().pending, 0);
  stream.stop();
});

test('a cleared card cannot come back from a slow host read even when the notice was lost', async () => {
  const request = Promise.withResolvers<Record<string, unknown>>(), shown: string[] = [];
  const { h, stream } = await streaming({ review: request.promise, notice: code => shown.push(code) });
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'review' }) });
  h.live({ ...ON, phase: 'review', pending: 1 });
  h.live({ ...ON, phase: 'waiting' });
  request.resolve({ code: 'review', label: 'already revoked', token: 'withdrawn' });
  await settle(8);
  assert.deepEqual(h.inputs, [{ phase: 'panel', session_id: 'session', mode: 'ask' }]);
  assert.deepEqual(shown, ['ready']);
  stream.stop();
});

test('practice requests one local check on release without relaying key or cursor data', async () => {
  const { h, stream } = await streaming();
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'practice', token: 'lesson' }) });
  stream.event('input.activity', { kind: 'move' });
  stream.event('input.activity', { kind: 'mouse_down' });
  assert.deepEqual(h.inputs, []);
  stream.event('input.activity', { kind: 'mouse_up' });
  stream.event('input.activity', { kind: 'key' });
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'practice', mode: 'guide', token: 'lesson' }]);
  stream.stop();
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
  stream.stop();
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

test('a session already on at start-up streams without a feed event', async () => {
  const { h } = await streaming();
  assert.deepEqual(h.ops(), ['stream.start']);
});

test('the stream follows the front window, and the same window is not started again', async () => {
  const { h, stream } = await streaming();
  stream.sampled(sample(640));
  await settle(5);
  stream.sampled(sample(641));
  await settle(5);
  assert.deepEqual(h.calls, [['stream.start', { pid: 702, window_id: 640, max_side: 1280, max_fps: 30 }],
    ['stream.start', { pid: 702, window_id: 641, max_side: 1280, max_fps: 30 }]]);
});

test('a front window readGate refuses is not streamed, and why is logged once per change', async () => {
  const { h, stream } = await streaming();
  const secret = sample(650, { front: { app: 'Secret', bundleId: 'com.secret', pid: 703, windowId: 650, title: 'x', urlHost: null } });
  stream.sampled(secret);
  stream.sampled(secret);
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.stop']);
  assert.deepEqual(h.logs.filter((l) => l.startsWith('LIVE not_streamed')), ['LIVE not_streamed window=650 reason=blacklisted']);
  for (const [s, reason] of [[sample(640, { secureInput: true }), 'secure_input'], [sample(640, { frontIncognito: null }), 'browser_unknown'],
    [sample(640, { locked: true }), 'screen_off'], [sample(640, { front: { ...sample(640).front!, pid: OWN } }), 'blacklisted']] as const) {
    stream.sampled(sample(640));
    await settle(5);
    assert.equal(h.ops().at(-1), 'stream.start');
    stream.sampled(s);
    await settle(5);
    assert.equal(h.ops().at(-1), 'stream.stop', reason);
    assert.equal(h.logs.at(-2), `LIVE not_streamed window=640 reason=${reason}`);
  }
  stream.sampled(sample(640));
  await settle(5);
  h.paused = true;
  stream.sampled(sample(640));
  await settle(5);
  assert.equal(h.ops().at(-1), 'stream.stop', 'paused');
  assert.ok(h.logs.includes('LIVE not_streamed window=640 reason=paused'));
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
  stream.stop();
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
  stream.stop();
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
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: false, url_host: 'www.google.com' } });
  stream.event('stream.frame', frame(641));
  await settle(8);
  assert.deepEqual(h.frames.map(f => f.window_id), [641]);
  stream.sampled(sample(640));
  assert.equal(h.invalidated.length, 1);
  assert.equal(h.calls.filter(([op]) => op === 'stream.start').length, 1);
  stream.stop();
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
  stream.stop();
});

test('while a frame is in flight only the latest pending frame is uploaded next', async () => {
  const { h, stream } = await streaming();
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  for (const i of [1, 2, 3]) stream.event('stream.frame', frame(640, i));
  await settle();
  assert.equal(h.frames.length, 1);
  gate.resolve();
  await settle(5);
  assert.deepEqual(h.frames.map((f) => f.jpeg_base64), ['JPEG1', 'JPEG3']);
  assert.equal(h.gets, 1);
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

test('stream.ended starts the stream once more on the front window, not again after a second end', async () => {
  const { h, stream } = await streaming();
  stream.event('stream.ended', { window_id: 640, reason: 'failed' });
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.start']);
  stream.event('stream.ended', { window_id: 640, reason: 'failed' });
  await settle(5);
  stream.sampled(sample(640));
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.start'], 'no loop');
  stream.event('stream.frame', frame(640));
  await settle(5);
  assert.equal(h.frames.length, 0, 'an ended stream forwards nothing');
  stream.sampled(sample(641));
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.start', 'stream.start'], 'a new front window starts it');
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

test('the display under the pointer shares one display through the desktop track and reports its scope', async () => {
  for (const scope of ['display', 'desktop']) {
    const shares: unknown[] = [], panels: boolean[] = [];
    const { stream } = await streaming({ state: { ...ON, scope }, panel: (_id, desktop) => panels.push(desktop), frames: {
      share: (...args) => { shares.push(args[5]); return () => {}; },
      windowVideo: () => { throw new Error('unused'); },
    } });
    assert.deepEqual([shares, panels, stream.status().scope], [[scope === 'display'], [true], scope]);
    stream.stop();
  }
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
    stream.stop();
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

test('a new panel receives its view status even when a different session had identical indicators', async () => {
  const changes: string[] = [];
  const state = { ...ON, receiving: true };
  const { h } = await streaming({ state, panel: id => changes.push(String(id)), changed: s => changes.push(s.phase) });
  h.live({ ...state, session_id: 'next' });
  h.live({ ...state, session_id: 'next' });
  assert.deepEqual(changes, ['session', 'sharing', 'next', 'sharing']);
});

test('a window frame dropped during panel focus breaks coordinate continuity even for identical pixels', async () => {
  const { h, stream } = await streaming();
  stream.event('stream.frame', frame(640));
  await settle(5);
  h.panel = true;
  stream.event('stream.frame', frame(640, 2));
  await settle(5);
  h.panel = false;
  stream.event('stream.frame', frame(640));
  await settle(5);
  assert.deepEqual(h.frames.map(f => [f.jpeg_base64, f.gap]), [['JPEG1', undefined], ['JPEG1', true]]);
});

const barFocus = (pid = OWN, app = pid): HelperAnswer => ({ ok: true, result: { focus: { pid, role: 'AXTextArea' }, app_pid: app } });

/** An `acting` notice while the panel is focused (`panel`) and the helper answers `answers`: the inputs posted, whether
 *  the view was invalidated and whether the stream stopped. */
async function actingWith(panel: boolean, answers: Record<string, (params: Record<string, unknown>) => HelperAnswer>) {
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true } });
  const invalidated = h.invalidated.length;
  h.panel = panel;
  Object.assign(h.answers, answers);
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one' }) });
  await settle();
  const seen = { inputs: [...h.inputs], invalidated: h.invalidated.length > invalidated, stopped: h.ops().includes('stream.stop') };
  stream.stop();
  return seen;
}

test('an acting notice while the user types in the collaboration bar is armed and keeps the view', async () => {
  const r = await actingWith(true, { 'ax.focused': () => barFocus() });
  assert.deepEqual(r, { inputs: [{ session_id: 'session', phase: 'armed', mode: 'act', token: 'one' }], invalidated: false, stopped: false });
});

test('an acting notice is not armed and drops the view under secure input, an unverified bar focus or an unclear focus', async () => {
  const signals = (o: Record<string, unknown>) => (): HelperAnswer => ({ ok: true, result: { focus_clear: true, locked: false, secure_input: false, ...o } });
  const cases: [boolean, Record<string, () => HelperAnswer>][] = [
    [true, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ secure_input: true }) }],
    [true, { 'ax.focused': () => barFocus(702) }],
    // The app and its focused element are two reads: both must be this app.
    [true, { 'ax.focused': () => barFocus(702, OWN) }],
    [true, { 'ax.focused': () => barFocus(OWN, 702) }],
    [true, { 'ax.focused': () => ({ ok: false, error: { code: 'timeout' } }) }],
    [true, { 'ax.focused': () => ({ ok: true, result: { focus: null, app_pid: OWN } }) }],
    [false, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ focus_clear: false }) }],
  ];
  for (const [panel, answers] of cases) {
    assert.deepEqual(await actingWith(panel, answers), { inputs: [], invalidated: true, stopped: true }, JSON.stringify(answers));
  }
});

test('a window frame while the bar verifiably holds the focus is sent', async () => {
  const { h, stream } = await streaming();
  stream.event('stream.frame', frame(640));
  await settle(5);
  h.panel = true;
  h.answers['ax.focused'] = () => barFocus();
  stream.event('stream.frame', frame(640, 2));
  await settle(5);
  assert.deepEqual(h.frames.map(f => [f.jpeg_base64, f.gap]), [['JPEG1', undefined], ['JPEG2', undefined]]);
  assert.ok(!h.ops().includes('stream.stop'));
  stream.stop();
});

test('a browser window sends no frame while the bar holds the focus: a page change on the same host cannot be seen then', async () => {
  const { h, stream } = await streaming();
  const tab = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
  stream.sampled(sample(641, { front: tab }));
  await settle(5);
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: false, url_host: 'example.com' } });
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
  stream.stop();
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

test('our stream is our own capture: the recording indicator does not hide her while it runs, and does after it ended', async () => {
  const { h, stream } = await streaming();
  const helper = { request: async (op: string) => {
    if (op === 'attention.sample') {
      return { ok: true as const, result: { ts: Date.now() / 1000, idle_s: 1, locked: false, secure_input: false, front: null, mouse_window: null,
        camera_active: false, mic_active: false, capture_indicator: true } };
    }
    return op === 'presence.watch' ? { ok: true as const, result: { watching: true } } : { ok: false as const, error: { code: 'unsupported' } };
  } };
  const samples: AttentionSample[] = [];
  const sampler = shellAttention({ argv: ['electron', '.'], helper, workspace: new WorkspaceWatch(helper), axWatch: new AxWatchMux(helper),
    media: () => true, helperY: appKitY, blacklist: new BlacklistFile('/nonexistent/blacklist.json'), settings: () => ({}),
    plan: () => shellPlan(DEFAULT_PLUGINS), agentd: { json: async () => ({ status: 200, body: {} }) },
    ownPids: () => [], userSpeaking: () => null, log: () => {}, onSystemPaused: () => {}, onSample: (s) => samples.push(s),
    ownCaptureRecent: () => stream.ownCaptureRecent() });
  const hides = async () => {
    const seen = samples.length;
    sampler!.refresh();
    assert.ok(await until(5, () => samples.length > seen));
    return captureHides(samples.at(-1)!.screenCaptured, () => true);
  };
  sampler!.helper(true);
  sampler!.agentd(true);
  try {
    assert.ok(await until(5, () => samples.length >= 1));
    assert.equal(await hides(), false, 'during our stream');
    // The stream ends and its one retry fails: none runs.
    h.answers['stream.start'] = () => ({ ok: false, error: { code: 'window_gone' } });
    stream.event('stream.ended', { window_id: 640, reason: 'window_gone' });
    await settle(5);
    assert.deepEqual(h.ops(), ['stream.start', 'stream.start', 'stream.stop']);
    h.now += 3000;
    assert.equal(await hides(), true, 'after it ended');
  } finally {
    sampler!.agentd(false);
  }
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
  stream.stop();
});

test('a browser tab turning private before the next sample is never forwarded', async () => {
  const { h, stream } = await streaming();
  const front = { ...sample(641).front!, app: 'Chrome', bundleId: 'com.google.Chrome', urlHost: 'example.com' };
  stream.sampled(sample(641, { front }));
  h.answers['browser.front_tab'] = () => ({ ok: true, result: { incognito: true, url_host: 'example.com' } });
  stream.event('stream.frame', frame(641));
  await settle();
  assert.equal(h.frames.length, 0);
  assert.equal(h.ops().at(-1), 'stream.stop');
  stream.stop();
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
  stream.stop();
});

test('only the current operation is armed, before a window read and once per review even on reload', async () => {
  const state = { ...ON, watch_input: true };
  const { h, stream } = await streaming({ state, review: Promise.resolve({ code: 'acting', token: 'second' }) });
  const notice = (code: string, token: string) => h.feed!({ event: 'live.notice',
    data: JSON.stringify({ session_id: 'session', code, token }) });
  notice('acting', 'first');
  await settle();
  notice('review', 'review');
  notice('acting', 'second');
  await settle();
  h.state = { ...state, panel_pending: true };
  h.reload!();
  await settle();
  stream.event('input.activity', { kind: 'scroll' });
  notice('acting', 'third');
  stream.event('input.activity', { kind: 'key' });
  await settle();
  const post = (phase: string, token: string) => ({ session_id: 'session', phase, mode: 'act', token });
  // The user's input no longer revokes the operation, so the third is armed too.
  assert.deepEqual(h.inputs, [post('armed', 'first'), post('armed', 'second'),
    { session_id: 'session', phase: 'panel', mode: 'ask' }, { ...post('interrupt', 'second'), input: 'wheel' },
    { ...post('interrupt', 'third'), input: 'key' }, post('armed', 'third')]);
  h.live(OFF);
  const on = { enabled: true, escape: true }, off = [{ enabled: true, escape: false }, { enabled: false }];
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, p]) => p), [on, ...off, on, ...off]);
  stream.stop();
});

test('only changed tiles of a granted picture are described, including edge pixels and a change back', () => {
  const width = 133, height = 77;
  const image = (data: string) => ({ width, height, data });
  let decoded = 0;
  const changes = new FrameChanges(picture => {
    decoded++;
    const buf = Buffer.alloc(width * height * 4);
    if (picture.data === 'new') {
      buf[buf.length - 1] = 9;
      buf[4 * (31 * width + 91)] = 20;
    }
    return buf;
  });
  changes.offer(1, image('A'));
  changes.offer(2, image('B'));
  assert.equal(decoded, 0);
  changes.track(true);
  const flags = Buffer.from([0, 1, 0, 0, 0, 1]).toString('base64');
  assert.deepEqual(changes.offer(3, image('new')), { regions: { base_seq: 2, changed: flags } });
  assert.deepEqual(changes.offer(4, image('new')), {});
  assert.deepEqual(changes.offer(5, image('B')), { regions: { base_seq: 4, changed: flags } });
  assert.equal(decoded, 3);
  assert.deepEqual(changes.offer(6, image('B'), true), { gap: true });
  changes.reset();
  assert.deepEqual(changes.offer(7, image('new')), {});
  changes.track(false);
  assert.deepEqual(changes.offer(8, image('A')), {});
  assert.equal(decoded, 3);
});

test('only an identical uncovered document can carry notes after a move, without an old frame or selection', async () => {
  for (const changed of ['nothing', 'screen', 'content', 'selection', 'cover', 'process', 'title']) {
    const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
    let bounds = BOUNDS, after = false;
    const app = { pid: 702, app_id: 'com.apple.TextEdit', app_name: 'TextEdit' };
    h.answers['apps.running'] = () => ({ ok: true, result: { apps: [{ ...app, launched_at: after && changed === 'process' ? 2 : 1 }] } });
    h.answers['windows.list'] = () => ({ ok: true, result: { windows: [
      ...(after && changed === 'cover' ? [{ ...app, pid: 204, bounds, window_id: 122 }] : []),
      { ...app, window_id: 640, title: after && changed === 'title' ? 'other' : 'document', bounds }] } });
    h.answers['ax.focused'] = () => ({ ok: true, result: { focus: { pid: app.pid, role: 'AXButton',
      element_key: '7', caret: null, editable: after && changed === 'selection',
      frame: { ...bounds, width: 70, height: 24 } } } });
    stream.event('stream.frame', frame(640));
    await settle();
    h.feed!({ event: 'annotations', data: JSON.stringify({ annotations: [{ kind: 'note', window_id: 640 }] }) });
    await settle();
    after = true;
    bounds = { ...BOUNDS, x: 98 };
    if (changed === 'screen') h.display = 'other';
    stream.sampled(sample(640, { frontBounds: bounds }));
    assert.equal(stream.pageSurface(), null);
    assert.equal(stream.mayPlace(640, 702, bounds), false);
    assert.deepEqual(h.invalidated.at(-1), { session_id: 'session', capture_id: 'view', seq: 2, moving: true });
    stream.event('stream.frame', { ...frame(640, changed === 'content' ? 2 : 1), bounds });
    await settle();
    assert.equal(h.frames.at(-1)?.moved_from, changed === 'nothing' ? 1 : undefined, changed);
    assert.equal(JSON.stringify(h.frames).includes('document'), false);
    stream.stop();
  }
});

const ended = (h: { logs: string[] }) => h.logs.filter(l => l.startsWith('collaboration ended: '));

test('each withdrawal logs its own cause while what the bar is told stays the same', async () => {
  const desktop = (o: { send?: (f: DesktopFrame) => Promise<void>; fail?: (reason: string) => void } = {}) => ({
    state: { ...ON, receiving: true, scope: 'desktop' },
    frames: {
      share: (_fps: number, _side: number, send: (f: DesktopFrame) => Promise<void>, failed: (reason: string) => void) => {
        o.send = send;
        o.fail = failed;
        return () => {};
      },
      windowVideo: () => { throw new Error('unused'); },
    } as LiveStreamPorts['frames'],
  });
  const picture = { data: 'JPEG', width: 4, height: 3, at: 1500, change: 0.4 };
  const cases: [string, string, () => Promise<{ h: ReturnType<typeof harness>['h']; stream: LiveStream }>][] = [
    ['blacklist_changed', 'connection_failed', async () => {
      const s = await streaming();
      s.h.rules = parseBlacklist({ mode: 'deny', bundle_ids: ['com.example.other'] });
      s.stream.sampled(sample(640));
      return s;
    }],
    ['helper_down', 'connection_failed', async () => {
      const s = await streaming();
      s.stream.helper(false);
      return s;
    }],
    ['state_read_failed', 'connection_failed', async () => {
      const s = await streaming();
      s.h.stateStatus = 500;
      s.h.reload!();
      return s;
    }],
    ['panel_read_failed', 'connection_failed', async () =>
      streaming({ state: { ...ON, panel_pending: true }, review: Promise.resolve(null as unknown as Record<string, unknown>) })],
    ['display_layout_changed', 'connection_failed', async () => {
      const s = await streaming();
      s.stream.layoutChanged();
      return s;
    }],
    ['frame_refused', 'connection_failed', async () => {
      const s = await streaming();
      s.h.taken = false;
      s.stream.event('stream.frame', frame(640));
      return s;
    }],
    ['desktop_frame_refused', 'connection_failed', async () => {
      const o: Parameters<typeof desktop>[0] = {};
      const s = await streaming(desktop(o));
      s.h.taken = false;
      await o.send!({ picture, captureMs: 1, screens: [BOUNDS], bounds: BOUNDS, target: null, left: null });
      return s;
    }],
    ['desktop_capture_failed', 'capture_failed', async () => {
      const o: Parameters<typeof desktop>[0] = {};
      const s = await streaming(desktop(o));
      o.fail!('unexpected private details');
      return s;
    }],
    ['desktop_permission_denied', 'permission_denied', async () => {
      const o: Parameters<typeof desktop>[0] = {};
      const s = await streaming(desktop(o));
      o.fail!('permission_denied');
      return s;
    }],
    ['stream_permission_denied', 'permission_denied', async () => {
      const s = await streaming();
      s.h.answers['stream.start'] = () => ({ ok: false, error: { code: 'permission_denied', message: 'private' } });
      s.stream.sampled(sample(646));
      return s;
    }],
  ];
  for (const [cause, failed, run] of cases) {
    const { h, stream } = await run();
    await settle(5);
    assert.equal(stream.status().ended, failed, cause);
    const lines = ended(h);
    assert.equal(lines.length, 1, cause);
    assert.match(lines[0], new RegExp(`^collaboration ended: cause=${cause} failed=${failed} seconds=\\d+ frames=\\d+ inputs_own=0 inputs_taken=0$`));
    stream.stop();
  }
});

test('a session end the shell sees logs its length, frames and input counts, reset for the next session', async () => {
  const { h, stream } = await streaming();
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one', label: 'confirm' }) });
  stream.event('input.activity', { kind: 'key', own: true });
  stream.event('input.activity', { kind: 'key', own: true });
  stream.event('input.activity', { kind: 'key', own: false });
  stream.event('stream.frame', frame(640));
  await settle(5);
  h.now += 7_400;
  h.live(OFF);
  assert.deepEqual(ended(h), ['collaboration ended: cause=agentd_ended failed=none seconds=7 frames=1 inputs_own=2 inputs_taken=1']);
  assert.equal(stream.status().phase, 'stopped');
  h.live({ ...ON, session_id: 'next' });
  h.now += 2_000;
  h.live({ ...ON, session_id: 'third' });
  assert.equal(ended(h).at(-1), 'collaboration ended: cause=replaced failed=none seconds=2 frames=0 inputs_own=0 inputs_taken=0');
  h.now += 1_000;
  stream.stop();
  assert.equal(ended(h).at(-1), 'collaboration ended: cause=agentd_stopped failed=none seconds=1 frames=0 inputs_own=0 inputs_taken=0');
});

test('a withdrawn session logs its end once, whether agentd then reports it ended or stops', async () => {
  for (const after of ['ended', 'stopped']) {
    const { h, stream } = await streaming();
    stream.helper(false);
    if (after === 'ended') h.live(OFF);
    stream.stop();
    assert.deepEqual(ended(h).map(l => l.split(' ').slice(2, 4).join(' ')), ['cause=helper_down failed=connection_failed'], after);
  }
});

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
  const probe = Promise.withResolvers<HelperAnswer>();
  h.panel = true;
  h.answers['ax.focused'] = (() => probe.promise) as unknown as () => HelperAnswer;
  const picture = { data: 'OLD', width: 4, height: 3, at: 1500, change: 0.4 };
  const sent = share.send!({ picture, captureMs: 1, screens: [BOUNDS], bounds: BOUNDS, target: null, left: null });
  await settle();
  h.live({ ...state, capture_id: 'next' });
  await settle();
  probe.resolve(barFocus());
  await sent;
  await settle(5);
  assert.deepEqual(h.frames.filter(f => f.jpeg_base64 === 'OLD').map(f => f.capture_id), []);
  stream.stop();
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
  stream.stop();
});
