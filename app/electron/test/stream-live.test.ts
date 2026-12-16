// LiveStream (src/main/stream/live.ts) with a fake helper and a fake agentd: the stream follows the plug-in, agentd's live
// session and the front window readGate allows; frames go to POST /live/frame; a held frame is sent once more; our stream
// is our own capture. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, type AttentionSample, parseBlacklist } from '../src/common/attention.ts';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import { captureHides } from '../src/common/give-way.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { shellAttention } from '../src/main/attention/shell.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { HELD_POLL_MS, LiveStream } from '../src/main/stream/live.ts';
import { settle, until } from './wait.ts';

const OWN = 4000;
const ON = { on: true, wanted: true, reason: null, ended: null, frame_side: 1280 };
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

function harness(o: { enabled?: boolean; state?: Record<string, unknown> } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const frames: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const h = {
    state: o.state ?? ON as Record<string, unknown>,
    frameReply: { taken: true, reason: null } as Record<string, unknown>,
    answers: {} as Record<string, (params: Record<string, unknown>) => HelperAnswer>,
    gets: 0,
    subscribed: 0,
    feed: null as ((e: { event: string; data: string }) => void) | null,
    reload: null as (() => void) | null,
    now: 1_000_000,
    paused: false,
    rules: parseBlacklist({ mode: 'deny', incognito: true, bundle_ids: ['com.secret'] }),
    calls, frames, logs, timers,
    ops: () => calls.map(([op]) => op),
    pending: () => timers.filter((t) => !t.cancelled),
    /** Runs the timers due now, as their clock would. */
    fire: async () => {
      for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
      await settle(5);
    },
    live: (state: Record<string, unknown>) => h.feed?.({ event: 'live', data: JSON.stringify(state) }),
  };
  const stream = new LiveStream({
    helper: { request: async (op, params = {}) => {
      calls.push([op, params]);
      const answer = h.answers[op];
      if (answer) return answer(params);
      return op === 'stream.start' ? { ok: true, result: { window_id: params.window_id, capturer_pid: 99, replaced: false } }
        : { ok: true, result: { stopped: true } };
    } },
    agentd: { json: async (method, path, body) => {
      if (method === 'GET' && path === '/live/state') {
        h.gets += 1;
        return { status: 200, body: h.state };
      }
      if (method === 'POST' && path === '/live/frame') {
        frames.push(body as Record<string, unknown>);
        return { status: 200, body: h.frameReply };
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
    after: (ms, fn) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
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
  assert.deepEqual(h.calls, [['stream.start', { pid: 702, window_id: 640, max_side: 1280 }]]);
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
  assert.deepEqual(h.calls, [['stream.start', { pid: 702, window_id: 640, max_side: 1280 }],
    ['stream.start', { pid: 702, window_id: 641, max_side: 1280 }]]);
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
  assert.deepEqual(h.frames, [{ seq: 1, jpeg_base64: 'JPEG7', width: 4, height: 3, window_id: 640, window: BOUNDS, captured_at: 1.5,
    change_ratio: 0.4 }]);
  h.live(OFF);
  await settle(5);
  stream.event('stream.frame', frame(640, 9));
  await settle(5);
  assert.equal(h.frames.length, 1);
});

test('a frame agentd held while she answered is sent once more, with a new seq, once /live/state says it is wanted', async () => {
  const { h, stream } = await streaming();
  h.frameReply = { taken: false, reason: 'held' };
  stream.event('stream.frame', frame(640, 7));
  await settle(5);
  assert.equal(h.frames.length, 1);
  assert.deepEqual(h.pending().map((t) => t.ms), [HELD_POLL_MS]);
  // Still answering: read again later, send nothing.
  h.state = { ...ON, wanted: false, reason: 'held' };
  await h.fire();
  assert.equal(h.frames.length, 1);
  assert.equal(h.pending().length, 1);
  h.state = ON;
  h.frameReply = { taken: true, reason: null };
  await h.fire();
  assert.equal(h.frames.length, 2);
  assert.deepEqual({ ...h.frames[1], seq: undefined }, { ...h.frames[0], seq: undefined });
  assert.equal(h.frames[1]!.seq, 2);
  assert.equal(h.pending().length, 0, 'no more reads once it was taken');
  h.live(ON);
  await settle(5);
  assert.equal(h.frames.length, 2, 'sent once');
});

test('a newer frame replaces the held one, and frames dropped for rate or unchanged are not sent again', async () => {
  const { h, stream } = await streaming();
  h.frameReply = { taken: false, reason: 'held' };
  stream.event('stream.frame', frame(640, 7));
  await settle(5);
  h.frameReply = { taken: true, reason: null };
  stream.event('stream.frame', frame(640, 8));
  await settle(5);
  assert.equal(h.pending().length, 0);
  for (const reason of ['rate', 'unchanged']) {
    h.frameReply = { taken: false, reason };
    stream.event('stream.frame', frame(640, 9));
    await settle(5);
    assert.equal(h.pending().length, 0, reason);
  }
  h.live(ON);
  await settle(5);
  assert.deepEqual(h.frames.map((f) => f.jpeg_base64), ['JPEG7', 'JPEG8', 'JPEG9', 'JPEG9']);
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

test('a helper that restarts runs no stream: it is started again on the new helper', async () => {
  const { h, stream } = await streaming();
  assert.equal(stream.ownCaptureRecent(), true);
  stream.helper(false);
  h.now += 3000;
  assert.equal(stream.ownCaptureRecent(), false);
  stream.helper(true);
  await settle(5);
  assert.deepEqual(h.ops(), ['stream.start', 'stream.start']);
});

test('with the plug-in off nothing subscribes, calls the helper or agentd, sets a timer or logs', async () => {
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
  assert.equal(h.timers.length, 0);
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
