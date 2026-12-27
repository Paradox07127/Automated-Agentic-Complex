// LiveStream (src/main/stream/live.ts) with a fake capture, helper and agentd: the share follows the plug-in and agentd's
// live session; pictures go to POST /live/frame; our share is our own capture. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { attentionSample, type FakeAnswer } from './fake-helper.ts';
import { LiveStream, type LiveStreamPorts } from '../src/main/stream/live.ts';
import type { DesktopFrame, ShareOptions } from '../src/main/stream/frames.ts';
import { TimelineRecorder } from '../src/main/timeline/recorder.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const OWN = 4000;
const ON = { session_id: 'session', capture_id: 'view', on: true, wanted: true, reason: null, ended: null, frame_side: 2560 };
const OFF = { on: false, wanted: false, reason: 'no_session', ended: 'stopped', frame_side: 2560 };
const BOUNDS = { x: 200, y: 120, width: 900, height: 600 };
const SCREEN = { x: 0, y: 0, width: 1920, height: 1080 };

/** TextEdit's window `windowId` of pid 702 in front, or none. */
function sample(windowId: number | null, o: Partial<AttentionSample> = {}): AttentionSample {
  const { front, ...rest } = attentionSample(o);
  return { ...rest, front: windowId === null ? null : { ...front!, windowId }, ...o };
}

/** The picture `n` of the window `windowId` on its display. */
const frame = (windowId: number, n = 1, over: Partial<DesktopFrame> = {}): DesktopFrame => ({ screens: [SCREEN], chosen: false,
  front: { pid: 702, windowId, title: 'notes.txt', bounds: BOUNDS, host: null, incognito: false }, masks: [],
  target: { pid: 702, windowId, bounds: BOUNDS }, picture: { data: `JPEG${n}`, width: 4, height: 3, at: 1500, views: [{ x: 0, y: 0, width: 4, height: 3 }] }, ...over });

function harness(o: { panel?: LiveStreamPorts['panel']; enabled?: boolean; state?: Record<string, unknown>; rules?: BlacklistRules;
  review?: Promise<Record<string, unknown>>; notice?: (code: string, request?: { token: string; label: string }) => void } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const frames: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const invalidated: unknown[] = [];
  const h = {
    state: o.state ?? ON as Record<string, unknown>,
    pending: null as Promise<void> | null,
    answers: {} as Record<string, (params: Record<string, unknown>, signal?: AbortSignal) => FakeAnswer | Promise<FakeAnswer>>,
    gets: 0,
    subscribed: 0,
    feed: null as ((e: { event: string; data: string }) => void) | null,
    reload: null as (() => void) | null,
    pointer: { x: 230, y: 182 }, forced: 0, held: 0, now: 1_000_000,
    stateStatus: 200, taken: true, interruptStatus: 200,
    panel: false, paused: false,
    /** Each share opened: what it was asked for, its receivers, whether it was stopped, and how often a picture was asked for at once. */
    shares: [] as { options: ShareOptions; send(f: DesktopFrame): Promise<boolean>; failed(reason: string): void; stopped: boolean; refreshed: number }[],
    push: (f: DesktopFrame) => h.shares.at(-1)!.send(f),
    rules: o.rules ?? parseBlacklist({ bundle_ids: ['com.secret'] }),
    calls, frames, logs, invalidated, inputs: [] as unknown[],
    ops: () => calls.map(([op]) => op),
    live: (state: Record<string, unknown>) => h.feed?.({ event: 'live', data: JSON.stringify(state) }),
  };
  const frameHub: LiveStreamPorts['frames'] = { share: (options, send, failed) => {
    const share = { options, send, failed, stopped: false, refreshed: 0 };
    h.shares.push(share);
    return { beforeInput: () => { h.held++; }, afterInput: () => { h.forced++; }, stop: () => { share.stopped = true; }, refresh: () => { share.refreshed++; } };
  } };
  const ports: LiveStreamPorts = {
    pointer: () => h.pointer,
    measurePage: () => undefined, frames: frameHub, panel: o.panel ?? (() => {}), changed: () => {},
    panelFocused: () => h.panel, notice: o.notice ?? (() => {}), pixels: () => null,
    helper: { request: async (op, params = {}, signal) => {
      calls.push([op, params]);
      const answer = h.answers[op];
      if (answer) return answer(params, signal);
      if (op === 'input.watch' || op === 'input.actions') return { ok: true, result: { watching: params.enabled === true } };
      if (op === 'attention.sample') return { ok: true, result: { focus_clear: true, locked: false, secure_input: false } };
      return { ok: true, result: {} };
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
        if ((body as { phase: string }).phase === 'interrupt') return { status: h.interruptStatus, body: {} };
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
  };
  const stream = new LiveStream(ports);
  const input = (phase: string, session_id = 'session') => {
    const body: Record<string, unknown> = { phase, session_id, mode: 'auto' };
    return stream.withActivity(body)!.activity;
  };
  return { h, stream, ports, input };
}

/** agentd and the helper up, TextEdit 640 in front, the session on: the share runs. */
async function streaming(o: Parameters<typeof harness>[0] = {}) {
  const setup = harness(o), { stream } = setup;
  stream.helper(true);
  stream.agentd(true);
  await settle(5);
  stream.sampled(sample(640));
  await settle(5);
  return setup;
}

test('both partial and sent words carry only six recent actions, aged at send time, and the current pointer', async () => {
  const { stream, h, input } = await streaming();
  await h.push(frame(640));
  for (const kind of ['click', 'click', 'submit', 'context_menu', 'click', 'shortcut', 'click']) {
    stream.event('input.action', { kind, pid: 702, keys: kind === 'shortcut' ? 'cmd+s' : 'typed',
      target: { window_title: 'notes.txt', label: 'To', role: 'AXTextField', value: 'private', selected_text: 'private' } });
    h.now += 1000;
  }
  const events = ['click', 'submit', 'context_menu', 'click', 'shortcut', 'click'].map((kind, i) => ({
    kind, label: 'To', role: 'AXTextField', ago: 6 - i, ...(kind === 'shortcut' && { keys: 'cmd+s' }),
  }));
  assert.deepEqual(input('draft_words'), { events, pointer: h.pointer });
  h.now += 59_000;
  h.pointer = { x: -15, y: 402 };
  assert.deepEqual(input('text'), { events: [{ ...events[5], ago: 60 }], pointer: h.pointer });
  h.now++;
  assert.deepEqual(input('text'), { events: [], pointer: h.pointer });
  assert.equal(input('draft_ready'), undefined);
  assert.equal(input('text', 'old'), undefined);
  stream.agentd(false);
});

test('only the window actually shared can contribute labels and pointer positions, and losing the view forgets them', async () => {
  const { stream, h, input } = await streaming({ state: { ...ON, scope: 'window' } });
  const click = (pid = 702, title = 'notes.txt') => stream.event('input.action', { kind: 'click', pid,
    target: { label: 'Save', role: 'AXButton', window_title: title } });
  assert.deepEqual(h.calls, [['input.actions', { enabled: true }]]);
  await h.push(frame(640));
  click(OWN);
  click(702, 'other');
  click(800);
  stream.event('input.action', { kind: 'text_input', pid: 702, text: 'private' });
  h.pointer = { x: 30, y: 30 };
  assert.deepEqual(input('text'), { events: [] });
  click();
  assert.deepEqual(input('text'), { events: [{ kind: 'click', label: 'Save', role: 'AXButton', ago: 0 }] });
  h.shares[0].failed('view_changed');
  click();
  assert.deepEqual(input('draft_words'), {});
  stream.sampled(sample(641));
  await h.push(frame(641));
  assert.deepEqual(input('text'), { events: [{ kind: 'window', label: 'notes.txt', ago: 0 }] });
  stream.sampled(sample(641, { secureInput: true }));
  click();
  assert.deepEqual(input('text'), {});
  stream.sampled(sample(641));
  await h.push(frame(641));
  assert.deepEqual(input('text'), { events: [] });
  stream.agentd(false);
});

test('private, excluded and companion inputs do not become user activity', async () => {
  const { stream, h, input } = await streaming();
  await h.push(frame(640));
  const click = (title: string | null = 'notes.txt') => stream.event('input.action', { kind: 'click', pid: 702, target: { window_title: title, label: 'private' } });
  const front = sample(640).front!;
  click(null);
  stream.event('input.action', { kind: 'shortcut', pid: 702, target: null, keys: 'cmd+s' });
  assert.deepEqual(input('text'), { events: [], pointer: h.pointer }, 'the window of these is not known');
  stream.sampled(sample(640, { front: { ...front, bundleId: 'com.secret' } }));
  click();
  assert.deepEqual(input('text'), {}, 'nothing goes out while an excluded app is in front');
  stream.sampled(sample(640, { front: { ...front, bundleId: 'com.apple.Safari' }, frontIncognito: true }));
  click();
  stream.sampled(sample(640));
  stream.controlInput('sending');
  click();
  stream.sampled(sample(641));
  stream.controlInput('sent');
  await h.push(frame(641));
  assert.deepEqual(input('text'), { events: [], pointer: h.pointer });
  assert.deepEqual([h.held, h.forced], [1, 1]);
  click();
  stream.controlInput('sending');
  h.live({ ...ON, wanted: false });
  assert.deepEqual(input('text'), {});
  h.live(ON);
  stream.controlInput('sent');
  assert.equal(h.forced, 1, 'a late result belongs to the closed share');
  await h.push(frame(641));
  assert.deepEqual(input('text'), { events: [], pointer: h.pointer });
  stream.agentd(false);
});

test('the checked picture can identify a public browser page even when background observation has no title or tab', async () => {
  const { stream, h, input } = await streaming({ rules: parseBlacklist({ titles: ['Private'], domains: ['bank.example'] }) });
  const front = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: null, urlHost: null };
  stream.sampled(sample(640, { front, frontIncognito: null }));
  await h.push(frame(640, 1, { front: { pid: 702, windowId: 640, bounds: BOUNDS, title: 'Page', host: 'docs.example', incognito: false } }));
  const click = () => stream.event('input.action', { kind: 'click', pid: 702, target: { window_title: 'Page', label: 'Open' } });
  click();
  stream.sampled(sample(640, { front, frontIncognito: true }));
  click();
  stream.sampled(sample(640, { front: { ...front, urlHost: 'bank.example' } }));
  click();
  stream.sampled(sample(640, { front: { ...front, title: 'Private' } }));
  click();
  stream.sampled(sample(640, { front, frontIncognito: null }));
  assert.deepEqual(input('text'), { events: [{ kind: 'click', label: 'Open', ago: 0 }], pointer: h.pointer });
  stream.agentd(false);
});

test('hiding her ends the action watch immediately, before another sample or the service response', async () => {
  const { stream, h } = await streaming();
  h.paused = true;
  stream.starting(null);
  await settle();
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.actions').map(([, p]) => p.enabled), [true, false]);
  stream.agentd(false);
});

test('a delayed helper stop cannot carry actions across a short pause', async () => {
  const { stream, h, input } = await streaming();
  const stopped = Promise.withResolvers<FakeAnswer>();
  h.answers['input.actions'] = p => p.enabled ? { ok: true, result: { watching: true } } : stopped.promise;
  h.live({ ...ON, wanted: false });
  h.live(ON);
  await h.push(frame(640));
  const target = { window_title: 'notes.txt' };
  stream.event('input.action', { kind: 'click', pid: 702, target });
  stopped.resolve({ ok: true, result: { watching: false } });
  await settle();
  stream.event('input.action', { kind: 'submit', pid: 702, target });
  assert.deepEqual(input('text'), { events: [{ kind: 'submit', ago: 0 }], pointer: h.pointer });
  stream.agentd(false);
});

test('the timeline and the awake share keep one action watch until the last one stops', async () => {
  const { stream, h, ports } = await streaming();
  const { helper, blacklist, ownPids, now, log } = ports;
  const timeline = new TimelineRecorder({ helper, blacklist, ownPids, now, log, axWatch: new AxWatchMux(helper),
    workspace: new WorkspaceWatch(helper), every: () => () => {}, post: async () => 200,
    policy: () => ({ allowText: true, allowTypedText: false, senseCounts: false }) });
  const switches = () => h.calls.filter(([op]) => op === 'input.actions').map(([, p]) => p.enabled);
  assert.deepEqual(switches(), [true]);
  timeline.intake(true);
  timeline.start();
  h.live({ ...ON, phase: 'dormant', dormant: true });
  await settle();
  assert.deepEqual(switches(), [true]);
  timeline.stop();
  await settle();
  assert.deepEqual(switches(), [true, false]);
  timeline.start();
  h.live(ON);
  await settle();
  timeline.stop();
  await settle();
  assert.deepEqual(switches(), [true, false, true]);
  stream.agentd(false);
  await settle();
  assert.deepEqual(switches(), [true, false, true, false]);
});

test('Escape twice elsewhere stops the current step and can be retried after a failed stop', async () => {
  const shown: string[] = [];
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true }, notice: code => shown.push(code) });
  const acting = (token: string) =>
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token }) });
  const escape = (at: number, own = false) => stream.event('input.activity', { kind: 'key', own, key: 'escape', at });
  acting('one');
  await settle();
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, p]) => p), [{ enabled: true, escape: true }]);
  escape(10);
  assert.deepEqual(h.inputs, []);
  escape(11.1);
  escape(11.5, true);
  escape(12.2);
  assert.deepEqual(h.inputs, []);
  h.interruptStatus = 503;
  escape(13.1);
  assert.deepEqual(h.inputs,
    [{ session_id: 'session', phase: 'interrupt', mode: 'act', token: 'one' }]);
  await settle();
  assert.equal(shown.at(-1), 'connectionError');
  h.interruptStatus = 200;
  escape(13.2);
  escape(13.3);
  await settle();
  assert.deepEqual(h.inputs[1], h.inputs[0]);
  escape(13.4);
  escape(13.5);
  assert.equal(h.inputs.length, 2, 'the acknowledged stop disarms Escape');
  acting('two');
  escape(14);
  acting('three');
  escape(14.1);
  assert.equal(h.inputs.length, 2);
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'interrupted' }) });
  await settle();
  assert.deepEqual(h.calls.filter(([op]) => op === 'input.watch').map(([, p]) => p).slice(-2),
    [{ enabled: true, escape: false }, { enabled: false }]);
  h.interruptStatus = 503;
  acting('four');
  escape(16);
  escape(16.1);
  h.live({ ...ON, session_id: 'next', watch_input: true });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'next', code: 'acting', token: 'four' }) });
  await settle();
  assert.equal(shown.at(-1), 'acting', 'the old session lost its stop reply');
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

test('dictation binds a browser window by its page, and none that is private, excluded or unread', async () => {
  const { h, stream } = await streaming({ state: { ...ON, capture_id: undefined, watch_input: true },
    rules: parseBlacklist({ domains: ['bank.com'], titles: ['Secret'] }) });
  const front = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: null, urlHost: null };
  stream.sampled(sample(640, { front, frontIncognito: null, frontBounds: BOUNDS }));
  h.answers['ax.focused'] = () => ({ ok: true, result: { focus: { pid: 702, frame: BOUNDS, element_key: 'k', editable: true, caret_offset: 1, selection_empty: true } } });
  for (const [host, incognito, title, bound] of [['docs.com', null, 'Form', true], ['docs.com', false, 'Form', true], ['docs.com', true, 'Form', false],
    ['bank.com', null, 'Form', false], [null, null, 'Form', false], ['docs.com', null, 'Secret form', false], ['docs.com', null, null, false]] as const) {
    h.answers['browser.front_tab'] = () => ({ ok: true, result: { url_host: host, incognito, window_id: 640 } });
    h.answers['windows.list'] = () => ({ ok: true, result: { windows: [{ window_id: 640, pid: 702, bounds: BOUNDS, layer: 0, title, app_id: 'com.apple.Safari', app_name: 'Safari' }] } });
    assert.equal((await stream.draftTarget())?.window_id, bound ? 640 : undefined, JSON.stringify([host, incognito, title]));
  }
  stream.agentd(false);
});

test('dictation does not wait for a browser that is slow to tell its page', async () => {
  const { h, stream } = await streaming({ state: { ...ON, capture_id: undefined, watch_input: true } });
  const front = { app: 'Safari', bundleId: 'com.apple.Safari', pid: 702, windowId: 640, title: null, urlHost: null };
  stream.sampled(sample(640, { front, frontIncognito: null, frontBounds: BOUNDS }));
  h.answers['windows.list'] = () => ({ ok: true, result: { windows: [{ window_id: 640, pid: 702, bounds: BOUNDS, layer: 0, title: 'Form', app_id: 'com.apple.Safari', app_name: 'Safari' }] } });
  // As HelperConnection does, the request ends with the helper's answer to the cancel.
  h.answers['browser.front_tab'] = (_, signal) => new Promise(resolve => signal?.addEventListener('abort', () =>
    resolve({ ok: false, error: { code: 'cancelled', message: '' } }), { once: true }));
  const late = Promise.withResolvers<string>(), timer = setTimeout(late.resolve, 1000, 'waited');
  try { assert.equal(await Promise.race([stream.draftTarget(), late.promise]), null); } finally { clearTimeout(timer); stream.agentd(false); }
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

test('a step whose name is private is read from the panel phase and shown', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'acting', token: 'one', label: 'tool.example.org' }),
    notice: (code, request) => shown.push([code, request]) });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one', private: true }) });
  await settle(8);
  assert.deepEqual(shown.at(-1), ['acting', { token: 'one', label: 'tool.example.org' }]);
  // The next step of the same act leaves the text up until its own is read; another act starts without it.
  for (const [token, label] of [['one', 'tool.example.org'], ['two', '']]) {
    shown.length = 0;
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token, private: true }) });
    assert.deepEqual(shown, [['acting', { token, label }]]);
    await settle(8);
  }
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

test('a protected first view rejects this request at once and the share waits for the next one', async () => {
  const idle = { ...ON, capture_id: undefined, phase: 'waiting' };
  const { h, stream } = await streaming({ state: idle });
  stream.sampled(sample(640, { secureInput: true }));
  h.live({ ...ON, phase: 'readingView' });
  stream.sampled(sample(640, { secureInput: true }));
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'blocked' }]);
  assert.equal(h.shares.length, 0);
  stream.sampled(sample(641));
  h.live({ ...ON, phase: 'readingView', receiving: false });
  h.shares[0].failed('blocked:blacklisted');
  assert.deepEqual(h.invalidated.slice(1), [{ session_id: 'session', capture_id: 'view', seq: 2, error: 'blocked' }]);
  h.live({ ...ON, phase: 'waiting' });
  h.shares[0].failed('blocked:blacklisted');
  assert.deepEqual(h.invalidated.slice(2), [{ session_id: 'session', capture_id: 'view', seq: 3 }], 'idle, nobody waits for it');
  assert.equal(h.shares[0].stopped, false);
  stream.agentd(false);
});

test('the window scope shows only the window in front, the display scope whole displays', async () => {
  const idle = { ...ON, scope: 'display', capture_id: undefined };
  const { h, stream } = await streaming({ state: idle });
  h.live({ ...idle, scope: 'window', capture_id: 'work' });
  h.live({ ...idle, capture_id: 'whole' });
  assert.deepEqual(h.shares.map(share => [share.options.only, share.stopped]), [[true, true], [false, false]]);
  stream.agentd(false);
});

test('a session takes no picture without a capture of agentd\'s, and one share serves request after request', async () => {
  const idle = { ...ON, capture_id: undefined, watch_input: true };
  const { h, stream } = await streaming({ state: idle });
  assert.equal(h.shares.length, 0);
  assert.equal(stream.ownCaptureRecent(), false);
  h.live({ ...idle, capture_id: 'first' });
  assert.equal(stream.ownCaptureRecent(), true);
  await h.push(frame(640));
  const { options } = h.shares[0];
  assert.equal(options.busy(), false);
  for (const token of ['one', 'two']) {
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'responding', token }) });
    assert.equal(options.busy(), true);
    h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'ready' }) });
    assert.equal(options.busy(), false);
  }
  assert.equal(h.shares[0].refreshed, 2, 'each request has a new picture read at once');
  assert.equal(h.shares.length, 1);
  h.live(idle);
  assert.equal(h.shares[0].stopped, true);
  await h.shares[0].send(frame(640, 2));
  assert.deepEqual(h.frames.map(f => f.capture_id), ['first']);
  assert.equal(h.invalidated.length, 0);
  stream.agentd(false);
});

test('the display the model chose is asked for by its bounds and its pictures are marked', async () => {
  const far = { x: -1280, y: 100, width: 1280, height: 800 };
  const { h, stream, input } = await streaming();
  const { options } = h.shares[0];
  assert.equal(options.chosen(), null);
  const before = h.shares[0].refreshed;
  h.live({ ...ON, display: far });
  assert.deepEqual(options.chosen(), far);
  assert.equal(h.shares[0].refreshed, before + 1, 'her choice does not wait for the next idle look');
  const pending = Promise.withResolvers<void>();
  h.pending = pending.promise;
  const sending = h.push(frame(640, 1, { screens: [far, SCREEN], chosen: true }));
  h.live(ON);
  pending.resolve();
  await sending;
  stream.event('input.action', { kind: 'submit', pid: 702, target: null });
  assert.deepEqual(input('text'), {}, 'the old upload cannot restore the withdrawn view');
  assert.equal(options.chosen(), null);
  await h.push(frame(640, 2));
  assert.deepEqual(h.frames.map(f => [f.screens, f.chosen]), [[[far, SCREEN], true], [[SCREEN], undefined]]);
  stream.agentd(false);
});

test('a capture that fails while nothing runs keeps the session and starts again for the next request', async () => {
  const { h, stream } = await streaming();
  h.shares[0].failed('capture_failed');
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'capture_failed' }]);
  stream.sampled(sample(640));
  assert.equal(h.shares.length, 1);
  assert.equal(stream.status().on, true);
  h.live({ ...ON, capture_id: 'next' });
  assert.equal(h.shares.length, 2);
  stream.agentd(false);
});

test('a changed view, a locked screen and a new session invalidate old work even during an upload', async () => {
  const { h, stream } = await streaming();
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  void h.push(frame(640, 1));
  await settle();
  h.shares[0].failed('view_changed');
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 2 }]);
  void h.push(frame(641, 3));
  await settle();
  stream.sampled(sample(641, { locked: true }));
  assert.equal(h.shares[0].stopped, true);
  assert.deepEqual(h.invalidated.at(-1), { session_id: 'session', capture_id: 'view', seq: 4 });
  h.live({ ...ON, session_id: 'fresh' });
  stream.sampled(sample(641));
  void h.push(frame(641, 4));
  gate.resolve();
  await settle(5);
  assert.deepEqual(h.frames.map((f) => f.jpeg_base64), ['JPEG1', 'JPEG3', 'JPEG4']);
  assert.equal(h.frames.at(-1)?.session_id, 'fresh');
  stream.agentd(false);
});

const barFocus = (pid = OWN, app = pid): FakeAnswer => ({ ok: true, result: { focus: { pid, role: 'AXTextArea' }, app_pid: app } });

/** Whether she may act while the panel is focused (`panel`) and the helper answers `answers`, and whether the view was
 *  invalidated. */
async function actingWith(panel: boolean, answers: Record<string, (params: Record<string, unknown>) => FakeAnswer>) {
  const { h, stream } = await streaming({ state: { ...ON, watch_input: true } });
  const invalidated = h.invalidated.length;
  h.panel = panel;
  Object.assign(h.answers, answers);
  const seen = { may: await stream.mayAct(), invalidated: h.invalidated.length > invalidated };
  stream.agentd(false);
  return seen;
}

test('a fatal desktop track closes the panel and watcher without reviving on a late feed event', async () => {
  const panels: (string | null)[] = [];
  const state = { ...ON, receiving: true, scope: 'display', watch_input: true };
  const { stream, h } = await streaming({ state, panel: id => panels.push(id) });
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'readingView', token: 'early', monitor: true }) });
  h.shares[0].failed('unexpected private details');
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
  for (const reason of ['connection_failed', 'connection_lost', 'response_failed', 'permission_denied', 'invalid_key', 'stopped']) {
    const standby: boolean[] = [];
    const { stream, h } = await streaming({ panel: (id, _, keep) => { if (!id) standby.push(!!keep); } });
    h.live({ ...OFF, ended: reason });
    h.live({ ...OFF, ended: reason });
    await h.push(frame(640));
    assert.deepEqual(standby, [['connection_failed', 'connection_lost', 'response_failed'].includes(reason)]);
    assert.equal(stream.status().on, false);
    assert.equal(stream.status().phase, reason === 'stopped' ? 'stopped' : 'failed', 'an idle panel no longer ends its session');
    assert.equal(h.frames.length, 0);
    assert.deepEqual(h.inputs, []);
    stream.agentd(false);
  }
});

test('an end of agentd keeps the bar on standby while the plug-in is on, and the plug-in going off closes it, also while agentd is away', async () => {
  const shown: [string | null, boolean][] = [], o = { enabled: true, panel: ((id, _, keep) => { shown.push([id, !!keep]); }) satisfies LiveStreamPorts['panel'] };
  const { stream, h } = await streaming(o);
  stream.agentd(false);
  assert.deepEqual(shown, [['session', false], [null, true]]);
  stream.agentd(true);
  await settle();
  stream.sampled(sample(640));
  assert.deepEqual(shown.at(-1), ['session', false]);
  assert.equal(h.shares.at(-1)?.stopped, false);
  stream.agentd(false);
  o.enabled = false;
  stream.agentd(false);
  assert.deepEqual(shown.at(-1), [null, false]);
  o.enabled = true;
  stream.agentd(true);
  await settle();
  stream.sampled(sample(640));
  assert.equal(h.shares.at(-1)?.stopped, true);
  assert.equal(stream.status().on, false);
  stream.agentd(false);
});

test('she may not act, and the view is dropped, under secure input, an unverified bar focus or an unclear focus', async () => {
  const signals = (o: Record<string, unknown>) => (): FakeAnswer => ({ ok: true, result: { focus_clear: true, locked: false, secure_input: false, ...o } });
  const cases: [boolean, Record<string, () => FakeAnswer>][] = [
    [true, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ secure_input: true }) }],
    // The app and its focused element are two reads: both must be this app.
    [true, { 'ax.focused': () => barFocus(702, OWN) }],
    [true, { 'ax.focused': () => barFocus(OWN, 702) }],
    [true, { 'ax.focused': () => ({ ok: true, result: { focus: null, app_pid: OWN } }) }],
    [false, { 'ax.focused': () => barFocus(), 'attention.sample': signals({ focus_clear: false }) }],
  ];
  for (const [panel, answers] of cases) {
    assert.deepEqual(await actingWith(panel, answers), { may: false, invalidated: true }, JSON.stringify(answers));
  }
  assert.deepEqual(await actingWith(false, {}), { may: true, invalidated: false });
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
  assert.deepEqual(h.shares.map(share => share.stopped), [true]);
  h.live({ ...ON, session_id: 'fresh' });
  assert.deepEqual(h.shares.map(share => share.stopped), [true, false]);
});

test('with the plug-in off nothing subscribes, calls the helper or agentd, or logs', async () => {
  const { h, stream } = harness({ enabled: false });
  stream.helper(true);
  stream.agentd(true);
  stream.sampled(sample(640));
  await settle(5);
  assert.equal(h.subscribed, 0);
  assert.deepEqual(h.calls, []);
  assert.equal(h.gets, 0);
  assert.equal(h.shares.length, 0);
  assert.equal(h.frames.length, 0);
  assert.equal(h.invalidated.length, 0);
  assert.deepEqual(h.logs, []);
  assert.equal(stream.ownCaptureRecent(), false);
});

test('late frame acceptance cannot restore a timed-out or revoked view and a policy edit requires fresh consent', async () => {
  const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  void h.push(frame(640));
  await settle();
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'frame_timeout' }) });
  gate.resolve();
  await settle();
  assert.equal(stream.pageSurface(), null);
  await h.push(frame(640, 2));
  assert.equal(stream.pageSurface()?.picture.data, 'JPEG2');
  h.rules = parseBlacklist({ bundle_ids: ['com.example.other'] });
  assert.equal(stream.pageSurface(), null);
  stream.sampled(sample(640));
  h.live(ON);
  await h.shares[0].send(frame(640, 3));
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end', mode: 'ask' }]);
  assert.equal(h.frames.length, 2);
  h.live({ ...ON, session_id: 'new' });
  await h.push(frame(640, 4));
  assert.equal(h.frames.at(-1)?.session_id, 'new');
  stream.withdraw('display_layout_changed');
  assert.deepEqual(h.inputs.at(-1), { session_id: 'new', phase: 'end', mode: 'ask' });
  stream.agentd(false);
});

test('an end the bar could not deliver stops the desktop share here and asks agentd to end once more', async () => {
  const { h, stream } = await streaming({ state: { ...ON, receiving: true, scope: 'display' } });
  stream.withdraw('panel_end_failed');
  await settle(5);
  assert.equal(h.shares[0].stopped, true);
  assert.deepEqual(h.inputs.at(-1), { session_id: 'session', phase: 'end', mode: 'ask' });
  assert.equal(stream.status().receiving, false);
  stream.agentd(false);
});

test('a restart cancelled from the old bar never opens a capture, and its late end cannot stop the next session', async () => {
  for (const order of ['feed first', 'reply first', 'new scope refused', 'other session', 'other scope', 'plug-in off', 'service lost']) {
    const panels: (string | null)[] = [];
    const options = { state: OFF, enabled: true, panel: (id: string | null) => { panels.push(id); } };
    const { stream, h } = await streaming(options);
    const panel = new AbortController(), old = { ...ON, scope: 'display' };
    const started = stream.starting('display', panel.signal);
    if (order === 'feed first') {
      h.live(old);
      panel.abort();
    }
    if (order === 'plug-in off' || order === 'service lost') {
      if (order === 'plug-in off') options.enabled = false;
      stream.agentd(order === 'plug-in off');
      options.enabled = true;
      h.state = old;
      stream.agentd(true);
      await settle();
      stream.sampled(sample(640));
    }
    started({ status: 200, body: old });
    panel.abort();
    if (order === 'new scope refused') {
      stream.starting('window')({ status: 409, body: { error: 'already_sharing' } });
    } else if (order === 'other session') {
      stream.starting('display')({ status: 200, body: { ...old, session_id: 'other' } });
    } else if (order === 'other scope') {
      stream.starting('window')({ status: 200, body: old });
    }
    h.live(old);
    assert.equal(h.shares.length, 0, order);
    assert.equal(panels.some(Boolean), false);
    assert.equal(stream.status().phase, 'stopped');
    assert.deepEqual(h.inputs, [{ phase: 'end', mode: 'ask', session_id: 'session' }]);
    h.live(OFF);
    const next = { ...ON, session_id: 'next', scope: 'window' };
    const allowed = stream.starting('window');
    if (order === 'feed first') h.live(next);
    allowed({ status: 200, body: next });
    if (order !== 'feed first') h.live(next);
    stream.withdraw('panel_end_failed', 'session');
    assert.deepEqual([panels.at(-1), h.shares.at(-1)?.stopped, stream.status().on], ['next', false, true]);
    stream.agentd(false);
  }
});
