// LiveStream (src/main/stream/live.ts) with a fake capture, helper and agentd: the share follows the plug-in and agentd's
// live session; pictures go to POST /live/frame; our share is our own capture. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { attentionSample, type FakeAnswer } from './fake-helper.ts';
import { LiveStream, type LiveStreamPorts } from '../src/main/stream/live.ts';
import { Bar } from '../src/main/stream/bar.ts';
import { collaborationEntry } from '../src/main/stream/entry.ts';
import type { DesktopFrame, ShareOptions } from '../src/main/stream/frames.ts';
import { TimelineRecorder } from '../src/main/timeline/recorder.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import type { BarDoing, BarView } from '../../../protocol/ui-bridge/collaboration.mts';
import { settle } from './wait.ts';

const OWN = 4000;
const ON = { session_id: 'session', capture_id: 'view', on: true, wanted: true, reason: null, ended: null, frame_side: 2576, frame_patches: 4784 };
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
  review?: Promise<Record<string, unknown>>; notice?: (code: string, request?: { token: string; label: string }) => void; doing?: (doing: BarDoing) => void } = {}) {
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
    interruptStatus: 200, paused: false,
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
    panelFocused: () => false, notice: o.notice ?? (() => {}), doing: o.doing ?? (() => {}),
    helper: { request: async (op, params = {}, signal) => {
      calls.push([op, params]);
      const answer = h.answers[op];
      if (answer) return answer(params, signal);
      if (op === 'input.watch' || op === 'input.actions') return { ok: true, result: { watching: params.enabled === true } };
      return { ok: true, result: {} };
    } },
    agentd: { json: async (method, path, body) => {
      if (method === 'GET' && path === '/live/state') {
        h.gets += 1;
        return { status: 200, body: h.state };
      }
      if (method === 'POST' && path === '/live/frame') {
        frames.push(body as Record<string, unknown>);
        await h.pending;
        return { status: 200, body: { taken: true } };
      }
      if (method === 'POST' && path === '/live/stop') return { status: 200, body: { stopped: true } };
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
    const body: Record<string, unknown> = { phase, session_id };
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
  stream.sampled(sample(641, { locked: true }));
  click();
  assert.deepEqual(input('text'), {});
  stream.sampled(sample(641));
  await h.push(frame(641));
  assert.deepEqual(input('text'), { events: [] });
  stream.agentd(false);
});

test('excluded and companion inputs do not become user activity', async () => {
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

test('the checked picture can identify a browser page, a private one too, even when background observation has no title or tab', async () => {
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
  assert.deepEqual(input('text'), { events: [{ kind: 'click', label: 'Open', ago: 0 }, { kind: 'click', label: 'Open', ago: 0 }], pointer: h.pointer });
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
  const { h, stream } = await streaming({ notice: code => shown.push(code) });
  // The user turned on Computer Control from the bar without ending the session.
  h.live({ ...ON, watch_input: true, phase: 'sharing' });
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
    [{ session_id: 'session', phase: 'interrupt', token: 'one' }]);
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

test('the panel can stop the current action before a hint arrives and after reconnecting', async () => {
  const shown: unknown[] = [];
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'acting', token: 'two', hint: 'Saving' }),
    notice: (code, request) => shown.push([code, request]) });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'acting', token: 'one' }) });
  h.state = { ...ON, panel_pending: true };
  h.reload!();
  h.live({ ...ON, phase: 'acting' });
  await settle(8);
  for (const at of [10, 10.1]) stream.event('input.activity', { key: 'escape', at });
  assert.deepEqual(h.inputs.at(-1), { session_id: 'session', phase: 'interrupt', token: 'two' }, 'Escape must target the turn after the gap');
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

/** What she is at and lacks, as the bar is told it, and agentd's notices of it. */
async function doing(o: Parameters<typeof harness>[0] = {}) {
  const told: (string | null)[][] = [];
  const setup = await streaming({ ...o, doing: ({ step, need }) => { told.push([step && [step.stage, step.op, step.name, step.since].join(), need]); } });
  const notice = (code: string, rest: object = {}, n = 0, stage = '', more = {}) => setup.h.feed?.({ event: 'live.notice',
    data: JSON.stringify({ session_id: 'session', code, ...rest, ...(n && { step: { n, stage, since: 1000.25, ...more } }) }) });
  /** What was told since the last call. */
  const news = () => told.splice(0);
  return { ...setup, notice, news, reads: () => setup.h.inputs.filter((i) => (i as { phase: string }).phase === 'panel').length };
}

/** The bar itself, for what it makes of all it is told. */
function realBar() {
  let view!: BarView;
  const never = () => assert.fail();
  const bar = new Bar({ show: (v) => { view = v; }, input: never, yieldFocus: never, hasKeyboard: () => false, listensOn: () => false,
    mayListen: () => false, check: () => {}, end: never, restart: never, settings: never, after: never, now: () => 5_000_000, log: never }, 'display');
  return { view: () => view, ports: { notice: (code: string, request?: { token: string; label: string }) => bar.notice(code, request), doing: (d: BarDoing) => bar.doing(d) } };
}

test('the bar is told what she is at, never an older step, and nothing once the request is over', async () => {
  const { h, stream, notice, news } = await doing();
  const one = { token: 'one' };
  notice('responding', one, 3, 'think');
  notice('responding', one, 5, 'act', { op: 'click', name: 'Save' });
  notice('responding', one, 4, 'look');
  notice('acting', { ...one, hint: 'Save' }, 5, 'act', { op: 'click', name: 'Save' });
  assert.deepEqual(news(), [['think,,,1000250', null], ['act,click,Save,1000250', null]]);
  // Words that may still come to nothing have no step.
  notice('responding', one);
  notice('ready');
  assert.deepEqual(news(), [[null, null]]);
  // agentd counts on through the session; another session starts anew.
  notice('responding', { token: 'two' }, 2, 'think');
  assert.deepEqual(news(), []);
  h.live({ ...ON, session_id: 'next' });
  h.feed?.({ event: 'live.notice', data: JSON.stringify({ session_id: 'next', code: 'responding', token: 'three', step: { n: 1, stage: 'think', since: 2 } }) });
  assert.deepEqual(news(), [['think,,,2000', null]]);
  stream.agentd(false);
});

test('what a request lacked is told with its end until the next one, a picture only when she gave no answer', async () => {
  const answer = Promise.withResolvers<Record<string, unknown>>();
  const { stream, notice, news } = await doing({ review: answer.promise });
  notice('ready', { need: 'accessibility' });
  notice('responding', { token: 'two' }, 1, 'think');
  notice('ready', { need: 'picture' });
  assert.deepEqual(news(), [[null, 'accessibility'], ['think,,,1000250', null], [null, 'picture']]);
  notice('ready', { need: 'picture', answer: true });
  answer.resolve({ code: 'answer', token: 'id', label: 'It is noon.', need: 'picture' });
  await settle(8);
  assert.deepEqual(news(), [[null, null]]);
  stream.agentd(false);
});

test('a connection to agentd that comes back tells what she is at or lacks', async () => {
  const { h, stream, news } = await doing({ review: Promise.resolve({ code: 'acting', token: 'one', label: 'Save' }) });
  for (const [state, want] of [
    [{ phase: 'acting', panel_pending: true, step: { n: 4, stage: 'act', op: 'click', since: 1000 } }, [['act,click,,1000000', null]]],
    [{ phase: 'sharing', need: 'busy' }, [[null, null], [null, 'busy']]],
    [{ phase: 'sharing', need: 'picture', panel_answer: true }, [[null, null]]],
  ] as const) {
    h.state = { ...ON, ...state };
    h.reload!();
    await settle(8);
    assert.deepEqual(news().filter((t, i, all) => t.join() !== all[i - 1]?.join()), want);
  }
  stream.agentd(false);
});

test('while the model is connected again she is at that, though the phase names no request', async () => {
  const { h, stream, notice, news } = await doing();
  notice('responding', { token: 'one' }, 1, 'think');
  notice('responding', { token: 'one' }, 2, 'reconnect');
  h.live({ ...ON, phase: 'reconnecting' });
  assert.deepEqual(news(), [['think,,,1000250', null], ['reconnect,,,1000250', null]]);
  notice('ready');
  assert.deepEqual(news(), [[null, null]]);
  stream.agentd(false);
});

test('the bar shows that the model is connected again until it is, whatever else of the session changes meanwhile', async () => {
  const { view, ports } = realBar(), { h, stream } = await streaming(ports), stages: unknown[] = [];
  const notice = (n: number, stage: string) => h.feed?.({ event: 'live.notice',
    data: JSON.stringify({ session_id: 'session', code: 'responding', token: 'one', step: { n, stage, since: 1000 } }) });
  notice(1, 'think');
  for (const receiving of [true, false, true]) {
    h.live({ ...ON, phase: 'reconnecting', receiving });
    notice(2, 'reconnect');
    stages.push(view().step?.stage);
  }
  assert.deepEqual(stages, ['reconnect', 'reconnect', 'reconnect']);
  notice(3, 'think');
  assert.equal(view().step?.stage, 'think');
  stream.agentd(false);
});

test('a read of the state that is older than her stage does not take it away', async () => {
  const { h, stream, notice, news } = await doing();
  h.reload!();
  h.live({ ...ON, phase: 'responding' });
  notice('responding', { token: 'one' }, 1, 'think');
  await settle(8);
  assert.deepEqual(news(), [['think,,,1000250', null]]);
  stream.agentd(false);
});

test('her words are read again when they may have changed, not for a new stage alone', async () => {
  const reply = Promise.withResolvers<Record<string, unknown>>();
  const shown: unknown[] = [];
  const { stream, notice, reads } = await doing({ review: reply.promise, notice: (_code, request) => { shown.push(request?.label); } });
  const spoken = { token: 'one', private: true };
  notice('acting', spoken, 1, 'think');
  // A stage that begins while they are read must not lose them.
  notice('acting', spoken, 2, 'act');
  reply.resolve({ code: 'acting', token: 'one', label: 'first' });
  await settle(8);
  notice('acting', spoken, 3, 'look');
  await settle(8);
  assert.deepEqual([reads(), shown], [1, ['', 'first']]);
  for (const change of [
    () => notice('acting', spoken, 3, 'look'),
    () => notice('yielding', spoken, 4, 'user'),
    () => notice('acting', { ...spoken, token: 'two' }, 5, 'act'),
    // The line came back: what she said meanwhile has no notice of its own.
    () => notice('acting', { ...spoken, token: 'two' }, 6, 'reconnect'),
    () => notice('acting', { ...spoken, token: 'two' }, 7, 'think'),
  ]) {
    const before = reads();
    change();
    await settle(8);
    assert.equal(reads(), before + 1, String(change));
  }
  stream.agentd(false);
});

test('what she says while she works is in the bar over its steps, and in no public event or log', async () => {
  const label = 'I am looking for the file\n✓ Finder', { view, ports } = realBar();
  const { h, stream } = await streaming({ review: Promise.resolve({ code: 'acting', token: 'one', label }), ...ports });
  const event = JSON.stringify({ session_id: 'session', code: 'acting', token: 'one', private: true, step: { n: 1, stage: 'act', op: 'click', since: 1 } });
  h.feed?.({ event: 'live.notice', data: event });
  await settle(8);
  assert.deepEqual([view().status, view().step?.stage, view().stops], [label, 'act', true]);
  assert.equal([...h.logs, event, JSON.stringify(stream.status())].join().includes('looking for'), false);
  stream.agentd(false);
});

test('agentd hears which input of the user made her step aside', async () => {
  const { h, stream } = await streaming();
  stream.aside('run', 'scroll');
  assert.deepEqual(h.inputs, [{ phase: 'aside', token: 'run', kind: 'scroll', session_id: 'session' }]);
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
  assert.deepEqual(h.inputs, [{ phase: 'panel', session_id: 'session' }]);
  assert.deepEqual(shown, ['interrupted']);
  stream.agentd(false);
});

test('an excluded first view rejects this request at once and the share waits for the next one', async () => {
  const idle = { ...ON, capture_id: undefined, phase: 'waiting' };
  const { h, stream } = await streaming({ state: idle });
  h.live({ ...ON, phase: 'readingView', receiving: false });
  h.shares[0].failed('blocked:blacklisted');
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'blocked' }]);
  h.live({ ...ON, phase: 'waiting' });
  h.shares[0].failed('blocked:blacklisted');
  assert.deepEqual(h.invalidated.slice(1), [{ session_id: 'session', capture_id: 'view', seq: 2 }], 'idle, nobody waits for it');
  assert.equal(h.shares[0].stopped, false);
  stream.agentd(false);
});

test('the window scope shows only the window in front, the display scope whole displays', async () => {
  const idle = { ...ON, scope: 'display', capture_id: undefined };
  const { h, stream } = await streaming({ state: idle });
  h.live({ ...idle, scope: 'window', capture_id: 'work' });
  h.live({ ...idle, capture_id: 'whole' });
  assert.deepEqual(h.shares.map(share => [share.options.only, share.stopped]), [[true, true], [false, false]]);
  assert.deepEqual([h.shares[1].options.side, h.shares[1].options.patches], [2576, 4784]);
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
  const next = frame(640, 2);
  next.picture.changed = 0;
  next.picture.changedRows = [[1, 0, 1]];
  await h.push(next);
  assert.deepEqual(h.frames.map(f => [f.screens, f.chosen]), [[[far, SCREEN], true], [[SCREEN], undefined]]);
  assert.equal('changed_rows' in h.frames[0], false);
  assert.deepEqual(h.frames[1].changed_rows, [[1, 0, 1]]);
  assert.deepEqual(h.frames[1].pointer, h.pointer);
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

test('a fatal desktop track closes the panel and watcher without reviving on a late feed event', async () => {
  const panels: (string | null)[] = [];
  const state = { ...ON, receiving: true, scope: 'display', watch_input: true };
  const { stream, h } = await streaming({ state, panel: id => panels.push(id) });
  h.feed!({ event: 'live.notice', data: JSON.stringify({ session_id: 'session', code: 'readingView', token: 'early', monitor: true }) });
  h.shares[0].failed('unexpected private details');
  await settle(4);
  assert.deepEqual(h.invalidated, [{ session_id: 'session', capture_id: 'view', seq: 1, error: 'capture_failed', end: true }]);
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

test('losing the helper retires a grant even if the supervisor restarts immediately', async () => {
  const { h, stream } = await streaming();
  assert.equal(stream.ownCaptureRecent(), true);
  stream.helper(false);
  h.now += 3000;
  assert.equal(stream.ownCaptureRecent(), false);
  stream.helper(true);
  await settle(5);
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end' }]);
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

test('late frame acceptance cannot restore a view of the display before or a revoked one and a policy edit requires fresh consent', async () => {
  const { h, stream } = await streaming({ state: { ...ON, page_text: true } });
  const gate = Promise.withResolvers<void>();
  h.pending = gate.promise;
  void h.push(frame(640));
  await settle();
  h.live({ ...ON, display: { x: -1280, y: 100, width: 1280, height: 800 } });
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
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end' }]);
  assert.equal(h.frames.length, 2);
  h.live({ ...ON, session_id: 'new' });
  await h.push(frame(640, 4));
  assert.equal(h.frames.at(-1)?.session_id, 'new');
  stream.withdraw('display_layout_changed');
  assert.deepEqual(h.inputs.at(-1), { session_id: 'new', phase: 'end' });
  stream.agentd(false);
});

test('a stop closes the share before agentd answers, and an agentd that did not take it is asked to end, not shown again', async () => {
  const { h, stream } = await streaming();
  const enter = collaborationEntry({ client: { json: () => new Promise(() => {}) }, starting: stream.starting.bind(stream) } as unknown as Parameters<typeof collaborationEntry>[0]);
  void enter('stop');
  assert.equal(h.shares[0].stopped, true, 'capture still open after Stop');
  assert.deepEqual([stream.status().on, stream.status().phase], [false, 'stopped']);
  h.live(ON);
  stream.sampled(sample(640));
  await h.push(frame(640));
  assert.equal(h.shares.length, 1);
  assert.deepEqual(h.frames, []);
  assert.deepEqual(h.inputs, [{ session_id: 'session', phase: 'end' }]);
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
    assert.deepEqual(h.inputs, [{ phase: 'end', session_id: 'session' }]);
    h.live(OFF);
    const next = { ...ON, session_id: 'next', scope: 'window' };
    const allowed = stream.starting('window');
    if (order === 'feed first') h.live(next);
    allowed({ status: 200, body: next });
    if (order !== 'feed first') h.live(next);
    stream.withdraw('stopped', 'session');
    assert.deepEqual([panels.at(-1), h.shares.at(-1)?.stopped, stream.status().on], ['next', false, true]);
    stream.agentd(false);
  }
});
