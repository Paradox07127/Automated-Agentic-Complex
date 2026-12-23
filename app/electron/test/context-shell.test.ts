// The screen context capturer wired as index.ts wires it (src/main/context/shell.ts): a fake platform helper, a fake agentd
// client, fake feed events and a fake clock. Nothing here reads the real system's windows, screen or clipboard.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type AttentionSample } from '../src/common/attention.ts';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { NO_ANSWER, type UserAnswer } from '../src/main/attention/sampler.ts';
import { shellContext } from '../src/main/context/shell.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

/** TextEdit's window 640 in front. */
function sample(): AttentionSample {
  return {
    ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null },
    frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false,
    cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null,
    frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null,
  };
}

const TEXTEDIT = { window_id: 640, pid: 702, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'notes.txt',
  app_name: 'TextEdit', app_id: 'com.apple.TextEdit' };

function setup(o: { argv?: string[]; settings?: Record<string, unknown>; helper?: Record<string, Answer>;
  agentd?: (path: string, body: Record<string, unknown>) => { status: number; body: Record<string, unknown> }
    | Promise<{ status: number; body: Record<string, unknown> }> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
  let clock = 1_763_539_200_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const state = { awareness: true, settings: o.settings ?? { share_window_text: true, share_screenshots: true, share_background_screenshots: true },
    attention: null as { user: UserAnswer; reading: boolean } | null };
  const requests: [string, Record<string, unknown>][] = [];
  const posts: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  const answers: Record<string, Answer> = {
    'windows.list': ok({ windows: [TEXTEDIT] }),
    'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: null }),
    'permissions.status': ok({ accessibility: 'granted' }),
    'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id }),
    'ax.window_text': ok({ snapshot_id: 'snap', matched: true, text: 'hello',
      nodes: [{ id: 0, parent: -1, role: 'AXStaticText', native_role: 'AXStaticText', value: 'hello', bounds: { x: 1, y: 2, width: 300, height: 20 } }],
      coverage: { status: 'complete', scope: 'visible_window', reasons: [], captured_nodes: 1, captured_chars: 5 } }),
    'capture.window': ok({ image: { format: 'jpeg', width: 800, height: 600, data: 'SlBFRw==' }, scale: 2 }),
    ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    const a = answers[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const axWatch = new AxWatchMux({ request });
  const context = shellContext({
    argv: o.argv ?? ['electron', '.'],
    helper: { request },
    axWatch,
    blacklist: new BlacklistFile(join(dir, 'blacklist.json')),
    agentd: {
      json: async (method, path, json) => {
        assert.equal(method, 'POST');
        const body = json as Record<string, unknown>;
        posts.push([path, body]);
        const r = (await o.agentd?.(path, body)) ?? (path === '/context/image' ? { status: 'error' in body ? 200 : 202, body: {} }
          : path === '/context/text' ? { status: 202, body: { accepted: true } } : { status: 200, body: {} });
        return { status: r.status, body: r.body };
      },
      text: async () => { throw new Error('no line is sent here'); },
    },
    plan: () => shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: state.awareness, screen_reading: true, screen_live: true }),
    settings: () => state.settings, ownPids: () => [4000], log: (line) => logs.push(line),
    attention: () => state.attention,
    refreshAttention: () => {},
    clock: {
      now: () => clock,
      after: (ms, fn) => {
        const t = { at: clock + ms, fn, live: true };
        timers.push(t);
        return () => { t.live = false; };
      },
    },
  });
  return {
    context, dir, state, requests, posts, logs, axWatch,
    /** The helper's hello (true) or exit (false), to the mux and the capturer as index.ts sends it. */
    helper: (running: boolean) => { axWatch.helper(running); context?.helper(running); },
    ops: () => requests.map(([op]) => op),
    beat: async () => { context?.update(sample()); await settle(30); },
    advance: async (ms: number) => {
      clock += ms;
      for (const t of timers.filter((x) => x.live && x.at <= clock)) {
        t.live = false;
        t.fn();
      }
      await settle(30);
    },
    request: async (mode: string, id = 'r1', reason = 'judge') => {
      context?.feed({ event: 'request', data: JSON.stringify({ seq: 1, request_id: id, window_id: 640, mode, reason }) });
      await settle(30);
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const imagePosts = (posts: [string, Record<string, unknown>][]) => posts.filter(([p]) => p === '/context/image').map(([, b]) => b);

test('ports: a feed request is answered through agentd\'s POST, under config.json\'s policy and the blacklist file', async () => {
  const s = setup();
  try {
    s.context!.agentd(true);
    // The first beat starts the automatic read, the second sends it.
    await s.beat();
    await s.beat();
    await s.request('image', 'r1');
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, jpeg_base64: 'SlBFRw==' }]);
    writeFileSync(join(s.dir, 'blacklist.json'), JSON.stringify({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }));
    await s.request('image', 'r2');
    assert.deepEqual(imagePosts(s.posts).at(-1), { request_id: 'r2', window_id: 640, url_host: null, error: 'permission_denied' });
    writeFileSync(join(s.dir, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
    s.state.settings = { share_window_text: true };
    await s.request('image', 'r3');
    assert.deepEqual(imagePosts(s.posts).at(-1), { request_id: 'r3', window_id: 640, url_host: null, error: 'permission_denied' });
    assert.ok(s.logs.includes('CAPTURE request_blocked id=r3 reason=local_policy'), s.logs.join('\n'));
    assert.equal(s.ops().filter((op) => op === 'capture.window').length, 1);
  } finally {
    s.context!.stop();
    s.done();
  }
});

test('manual reading alongside live collaboration never watches or uploads the front window on a beat', async () => {
  const s = setup();
  const reads = () => s.ops().filter(op => op === 'ax.window_text').length;
  try {
    s.state.awareness = false;
    s.state.attention = { user: NO_ANSWER, reading: true };
    s.context!.agentd(true);
    await s.beat();
    await s.advance(10_000);
    await s.beat();
    await s.request('image', 'stale', 'judge');
    assert.equal(s.ops().length, 0);
    assert.equal(s.posts.length, 0);
    await s.request('text', 'named', 'look_window');
    await s.request('image', 'direct', 'look');
    assert.deepEqual(s.posts.map(([path, body]) => [path, body.request_id]), [
      ['/context/text', 'named'], ['/context/image', 'direct'],
    ]);
    assert.equal(reads(), 1);
    assert.ok(!s.ops().includes('ax.watch'));

    s.context!.agentd(false);
    s.state.awareness = true;
    s.context!.agentd(true);
    await s.beat();
    await s.beat();
    assert.equal(reads(), 2);
    assert.equal(s.posts.at(-1)?.[1].request_id, null);
  } finally {
    s.context!.stop();
    s.done();
  }
});

test('stopped right after a helper restart, it still drops its watch: the next subscriber is not watched on the old app', async () => {
  const s = setup({ settings: { share_window_text: true } });
  const watches = () => s.requests.filter(([op]) => op === 'ax.watch').map(([, p]) => p.pid);
  try {
    s.context!.agentd(true);
    await s.beat();
    assert.deepEqual(watches(), [702]);
    s.helper(false);
    s.helper(true);
    s.context!.agentd(false);
    await settle(30);
    await s.axWatch.set('activity', { pid: 800, notifications: ['value'], onNotification: () => {} });
    assert.equal(watches().at(-1), 800);
  } finally {
    s.context!.stop();
    s.done();
  }
});

test('before agentd answers whether its intake is paused, a feed request is refused and no window is read', async () => {
  const s = setup();
  try {
    s.state.attention = { user: NO_ANSWER, reading: false };
    s.context!.agentd(true);
    await s.request('image', 'r1');
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }]);
    assert.equal(s.ops().includes('capture.window'), false);
    s.state.attention = { user: NO_ANSWER, reading: true };
    await s.request('image', 'r2');
    assert.equal(imagePosts(s.posts).at(-1)!.jpeg_base64, 'SlBFRw==');
  } finally {
    s.context!.stop();
    s.done();
  }
});

test('a text read queued behind a slow POST is not sent once the screen locks while it waits', async () => {
  let release = () => {};
  let first = true;
  const s = setup({
    agentd: (path) => {
      if (path !== '/context/text' || !first) return { status: 202, body: { accepted: true } };
      first = false;
      return new Promise((resolve) => { release = () => resolve({ status: 202, body: { accepted: true } }); });
    },
  });
  const texts = () => s.posts.filter(([p]) => p === '/context/text').map(([, b]) => b.request_id);
  try {
    s.context!.agentd(true);
    await s.beat();
    await s.beat();
    assert.deepEqual(texts(), [null], 'the automatic read\'s POST hangs');
    await s.request('text', 'r2');
    await s.beat();
    s.context!.update({ ...sample(), locked: true });
    await settle(30);
    release();
    await settle(30);
    s.context!.update({ ...sample(), locked: true });
    await settle(30);
    assert.deepEqual(texts(), [null]);
  } finally {
    release();
    s.context!.stop();
    s.done();
  }
});
