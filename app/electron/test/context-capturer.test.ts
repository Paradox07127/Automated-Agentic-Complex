// The screen context loop (src/main/context/): its request handling, automatic reads, failure
// reports and selection reads, on a fake platform helper, a fake agentd, fake attention beats and a fake clock. Nothing here reads the real
// system's windows, screen or clipboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type AttentionWindow, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { type AgentdReply, type ContextPolicy, contextPolicy } from '../src/common/screen-context.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { NO_ANSWER, type UserAnswer } from '../src/main/attention/sampler.ts';
import { type ContextPorts, startContext, textAreaRatio } from '../src/main/context/capturer.ts';
import { settle } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });
type Answer = HelperAnswer | ((params: Record<string, unknown>) => HelperAnswer | Promise<HelperAnswer>);

const win = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});

function sample(over: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: win(), frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null,
    secureInput: false, fullscreen: false, cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null,
    frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: null, edge: null, frontBounds: null, ...over,
  };
}

/** `window`s as `windows.list` with `include_titles` gives them. */
const TEXTEDIT = { window_id: 640, pid: 702, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'notes.txt',
  app_name: 'TextEdit', app_id: 'com.apple.TextEdit' };
const NOTES = { window_id: 77, pid: 800, bounds: { x: 40, y: 60, width: 900, height: 700 }, layer: 0, alpha: 1, title: 'Groceries',
  app_name: 'Notes', app_id: 'com.apple.Notes' };
const list = (...windows: Record<string, unknown>[]) => ok({ windows });
/** `front` as `attention.sample` gives it. */
const TEXTEDIT_FRONT = { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', window: TEXTEDIT };

/** An `ax.window_text` reply. */
const axText = (text: string, over: Record<string, unknown> = {}) => ok({
  snapshot_id: 'snap', matched: true, text,
  nodes: [{ id: 0, parent: -1, role: 'AXStaticText', native_role: 'AXStaticText', value: text, bounds: { x: 1, y: 2, width: 300, height: 20 } }],
  coverage: { status: 'complete', scope: 'visible_window', reasons: [], captured_nodes: 1, captured_chars: [...text].length },
  ...over,
});


const TEXT_ON: ContextPolicy = { ...contextPolicy({}), allowText: true };
const ALL_ON: ContextPolicy = { allowText: true, allowImages: true, level: 'window', redact: true };
const WINDOW_TEXT: ContextPolicy = { ...TEXT_ON, level: 'window' };

function setup(o: { helper?: Record<string, Answer>; policy?: ContextPolicy; blacklist?: BlacklistRules;
  post?: (path: string, body: Record<string, unknown>) => AgentdReply } = {}) {
  let clock = 1_763_539_200_000;
  let refreshes = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const state = { policy: o.policy ?? TEXT_ON, user: NO_ANSWER as UserAnswer };
  const requests: [string, Record<string, unknown>][] = [];
  const posts: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = {
    'windows.list': list(TEXTEDIT, NOTES),
    'attention.sample': ok({ ts: 0, locked: false, secure_input: false, front: TEXTEDIT_FRONT }),
    'permissions.status': ok({ accessibility: 'granted', screenRecording: 'granted', microphone: 'denied', automation: 'notDetermined',
      inputMonitoring: 'denied' }),
    'ax.window_text': axText('hello'),
    'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id }),
    'capture.window': ok({ image: { format: 'jpeg', width: 800, height: 600, data: 'SlBFRw==' }, scale: 2 }),
    'ocr.recognize': ok({ text: 'seen', languages: ['zh-Hans', 'en-US'],
      lines: [{ text: 'seen', bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, confidence: 1 }] }),
    ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<HelperAnswer> => {
    requests.push([op, params]);
    const a = helper[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const axWatch = new AxWatchMux({ request });
  const ports: ContextPorts = {
    helper: { request },
    axWatch,
    post: async (path, body) => {
      posts.push([path, body]);
      if (o.post) return o.post(path, body);
      if (path === '/context/text') return { status: 202, body: { accepted: true } };
      if (path === '/context/image') return { status: 'error' in body ? 200 : 202, body: {} };
      if (path === '/look') return { status: 202, body: { request_id: 'look-1' } };
      return { status: 200, body: {} };
    },
    blacklist: () => o.blacklist ?? NO_RULES,
    policy: () => state.policy,
    user: () => state.user,
    refreshAttention: () => { refreshes += 1; },
    ownPids: () => [4000, 4001],
    newId: () => 'ocr-snap',
    now: () => clock,
    after: (ms, fn) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    log: (line) => logs.push(line),
  };
  const c = startContext(ports);
  return {
    c, requests, posts, logs, helper, state,
    ops: () => requests.map(([op]) => op),
    reads: () => requests.filter(([op]) => op === 'ax.window_text').length,
    refreshes: () => refreshes,
    /** One attention beat, then whatever it unblocked. */
    beat: async (s: AttentionSample = sample()) => { c.update(s); await settle(30); },
    /** The helper's `ax.notification` on the shared watch. */
    notify: (data: Record<string, unknown>) => axWatch.event('ax.notification', { watch_id: 'shared', ...data }),
    advance: async (ms: number) => {
      clock += ms;
      for (const t of timers.filter((x) => x.live && x.at <= clock)) {
        t.live = false;
        t.fn();
      }
      await settle(30);
    },
    request: async (mode: string, windowId = 640, reason = 'judge', id = 'r1') => {
      c.feed({ event: 'request', data: JSON.stringify({ seq: 1, request_id: id, window_id: windowId, mode, reason }) });
      await settle(30);
    },
  };
}

/** A started capturer whose first automatic read of the front window is done, with empty records. */
async function running(o: Parameters<typeof setup>[0] = {}) {
  const s = setup(o);
  s.c.start('automatic');
  await s.beat();
  await s.beat();
  s.requests.length = s.posts.length = s.logs.length = 0;
  return s;
}

const textPosts = (posts: [string, Record<string, unknown>][]) => posts.filter(([p]) => p === '/context/text').map(([, b]) => b);
const imagePosts = (posts: [string, Record<string, unknown>][]) => posts.filter(([p]) => p === '/context/image').map(([, b]) => b);

// ---- text requests

test('text request for the front window: AX text, checked again at the next beats, posted with the request id', async () => {
  const s = await running();
  await s.request('text');
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.window_text')?.[1], { pid: 702, level: 'focused' });
  assert.equal(textPosts(s.posts).length, 0, 'waits for the beat after the read');
  await s.beat();
  await s.beat();
  const [body] = textPosts(s.posts);
  assert.equal(body?.request_id, 'r1');
  assert.equal(body?.source, 'ax');
  assert.equal(body?.text, 'hello');
  assert.equal(body?.window_id, 640);
  assert.ok(s.logs.includes('CAPTURE request id=r1 mode=text result=accepted'));
});

test('text request: a blacklisted window is not read', async () => {
  const s = await running({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }) });
  await s.request('text');
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=blacklisted'));
  assert.equal(s.posts.length, 0);
});

test('text request: secure input blocks the read', async () => {
  const s = await running({ helper: { 'attention.sample': ok({ ts: 0, locked: false, secure_input: true, front: null }) } });
  await s.request('text');
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=secure_input'));
});

test('image request: a browser window never seen in front is blocked as browser_unknown', async () => {
  const chrome = { ...NOTES, app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': list(TEXTEDIT, chrome) } });
  await s.request('image', 77);
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=browser_unknown'));
  assert.ok(!s.ops().includes('capture.window'));
});

test('text request: our own window is never read', async () => {
  const own = { ...NOTES, pid: 4000, app_name: 'Agentic Complex', app_id: 'local.agenticcomplex.electron' };
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': list(TEXTEDIT, own) } });
  await s.request('ocr', 77);
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=blacklisted'));
  assert.ok(!s.ops().includes('ocr.recognize'));
});

test('text request: a window behind at the focused level is refused, never read by OCR instead', async () => {
  const s = await running();
  await s.request('text', 77);
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=ax_unavailable'));
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.ok(!s.ops().includes('ocr.recognize'));
});

test('text request: without the Accessibility permission, OCR answers when consent allows it', async () => {
  const s = await running({ policy: ALL_ON, helper: { 'permissions.status': ok({ accessibility: 'denied' }) } });
  await s.request('text');
  assert.deepEqual(s.requests.find(([op]) => op === 'ocr.recognize')?.[1], { window_id: 640 });
  const [body] = textPosts(s.posts);
  assert.equal(body?.source, 'ocr');
  assert.equal(body?.request_id, 'r1');
  assert.deepEqual(body?.coverage, { status: 'partial', scope: 'window_image_ocr_normalized_bottom_left',
    reasons: ['ocr_can_miss_visual_content'], captured_nodes: 1, captured_chars: 4 });
});

test('text request: an AX read that fails or times out is logged, nothing is sent', async () => {
  const s = await running({ helper: { 'ax.window_text': err('helper_timeout') } });
  await s.request('text');
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=ax_empty'));
  await s.beat();
  assert.equal(s.posts.length, 0);
});

test('text request: the front window changed during the read drops the text', async () => {
  const s = await running();
  await s.request('text');
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.ok(s.logs.includes('CAPTURE text_dropped id=r1 window=640 reason=window_changed'));
  await s.beat();
  assert.equal(textPosts(s.posts).length, 0);
});

test('text request: the window became blacklisted before the send drops the text', async () => {
  const s = await running({ blacklist: parseBlacklist({ mode: 'deny', title_patterns: ['^Private'] }) });
  await s.request('text');
  await s.beat(sample({ front: win({ title: 'Private notes' }) }));
  assert.ok(s.logs.includes('CAPTURE text_dropped id=r1 window=640 reason=window_changed'));
  assert.equal(textPosts(s.posts).length, 0);
});

test('text request: no beat after the read (locked or stopped) drops the text', async () => {
  const s = await running();
  await s.request('text');
  await s.advance(3000);
  await s.beat();
  assert.equal(textPosts(s.posts).length, 0);
});

test('text request: a locked or asleep beat after the read drops the text', async () => {
  for (const over of [{ locked: true }, { asleep: true }]) {
    const s = await running();
    await s.request('text');
    await s.beat(sample(over));
    await s.beat();
    await s.beat();
    assert.equal(textPosts(s.posts).length, 0);
  }
});

test('text request: stop while the read waits for its beat drops the text', async () => {
  const s = await running();
  await s.request('text');
  s.c.stop();
  await s.beat();
  assert.equal(textPosts(s.posts).length, 0);
});

test('text request: consent revoked during the read drops the text; the settings save owns the revocation', async () => {
  const s = await running();
  s.helper['ax.window_text'] = async () => {
    s.state.policy = contextPolicy({});
    return axText('hello');
  };
  await s.request('text');
  s.c.update(sample());
  await settle(30);
  await s.beat();
  await s.beat();
  assert.equal(textPosts(s.posts).length, 0);
  await s.request('text', 640, 'judge', 'r2');
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r2 reason=local_policy'));
  assert.ok(!s.posts.some(([p]) => p === '/context/privacy/sync'));
});

test('manual reading cannot resume a pending window lookup after consent is revoked and restored', async () => {
  const s = setup({ policy: ALL_ON });
  s.c.start('manual');
  await s.beat();
  let resume!: (result: HelperAnswer) => void;
  s.helper['windows.list'] = () => new Promise<HelperAnswer>(done => { resume = done; });
  await s.request('text', 640, 'look_window');
  s.state.policy = contextPolicy({});
  await s.beat();
  s.state.policy = ALL_ON;
  await s.beat();
  resume(list(TEXTEDIT));
  await s.beat();
  assert.equal(s.reads(), 0);
  assert.equal(textPosts(s.posts).length, 0);
  s.helper['windows.list'] = list(TEXTEDIT);
  await s.request('text', 640, 'look_window', 'fresh');
  assert.deepEqual(textPosts(s.posts).map(p => p.request_id), ['fresh']);
  s.c.stop();
});

test('requests: only between start and stop', async () => {
  const s = setup();
  await s.request('text');
  assert.equal(s.requests.length, 0);
  s.c.start('automatic');
  s.c.stop();
  await s.request('text');
  assert.ok(!s.ops().includes('windows.list'));
});

test('requests: one read at a time', async () => {
  let release!: (a: HelperAnswer) => void;
  const s = await running();
  s.helper['ax.window_text'] = () => new Promise<HelperAnswer>((r) => { release = r; });
  await s.request('text');
  await s.request('text', 640, 'judge', 'r2');
  assert.ok(s.logs.includes('CAPTURE request_dropped id=r2 reason=read_busy'));
  release(axText('x'));
  await settle(30);
});

test('requests: an image request while a read runs is reported capture_failed', async () => {
  let release!: (a: HelperAnswer) => void;
  const s = await running({ policy: ALL_ON });
  s.helper['ax.window_text'] = () => new Promise<HelperAnswer>((r) => { release = r; });
  await s.request('text');
  await s.request('image', 640, 'judge', 'r2');
  assert.ok(s.logs.includes('CAPTURE request_dropped id=r2 reason=read_busy'));
  assert.ok(!s.ops().includes('capture.window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r2', window_id: 640, url_host: null, error: 'capture_failed' }]);
  release(axText('x'));
  await settle(30);
});

test('requests: an OCR request that finds a read started while it looked the window up is dropped and reported', async () => {
  let releaseList!: (a: HelperAnswer) => void, releaseText!: (a: HelperAnswer) => void;
  let lists = 0;
  const s = await running({ policy: ALL_ON });
  s.helper['windows.list'] = () => (lists++ === 0 ? new Promise<HelperAnswer>((r) => { releaseList = r; }) : list(TEXTEDIT, NOTES));
  s.helper['ax.window_text'] = () => new Promise<HelperAnswer>((r) => { releaseText = r; });
  await s.request('ocr', 640, 'judge', 'r1');
  await s.request('text', 640, 'judge', 'r2');
  assert.ok(s.ops().includes('ax.window_text'));
  releaseList(list(TEXTEDIT, NOTES));
  await settle(30);
  assert.ok(!s.ops().includes('ocr.recognize'));
  assert.ok(s.logs.includes('CAPTURE request_dropped id=r1 reason=read_busy'), s.logs.join('\n'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'capture_failed' }]);
  releaseText(axText('x'));
  await settle(30);
});

test('requests: an unknown mode is dropped', async () => {
  const s = await running({ policy: ALL_ON });
  await s.request('video');
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=local_policy'));
  assert.equal(s.posts.length, 0);
});

test('helper not running: a text request is dropped, an image request reports window_gone', async () => {
  const gone = () => err('helper_exited');
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': gone, 'attention.sample': gone, 'permissions.status': gone } });
  await s.request('text');
  assert.ok(s.logs.includes('CAPTURE request_dropped id=r1 reason=no_window'));
  await s.request('image', 640, 'judge', 'r2');
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r2', window_id: 640, url_host: null, error: 'window_gone' }]);
});

// ---- image requests

test('image request: the window as JPEG, our own capture marked while it runs, posted with the url host', async () => {
  let duringCapture: boolean | null = null;
  const s = await running({ policy: ALL_ON });
  s.helper['capture.window'] = () => {
    duringCapture = s.c.ownCaptureRecent();
    return ok({ image: { format: 'jpeg', width: 800, height: 600, data: 'SlBFRw==' }, scale: 2 });
  };
  await s.request('image');
  assert.deepEqual(s.requests.find(([op]) => op === 'capture.window')?.[1], { window_id: 640, format: 'jpeg', max_long_side: 1280 });
  assert.equal(duringCapture, true);
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, jpeg_base64: 'SlBFRw==' }]);
  assert.equal(s.c.ownCaptureRecent(), true, 'for 3 s after');
  await s.advance(3000);
  assert.equal(s.c.ownCaptureRecent(), false);
});

test('image request: a secure-input reading that is not false counts as secure input, nothing is captured or sent', async () => {
  for (const reading of [{}, { secure_input: 'no' }, { secure_input: false }]) {
    const s = await running({ policy: ALL_ON });
    s.helper['attention.sample'] = (p) => p.signals_only === true ? ok({ ts: 0, locked: false, ...reading })
      : ok({ ts: 0, locked: false, secure_input: false, front: TEXTEDIT_FRONT });
    await s.request('image');
    const captured = reading.secure_input === false;
    assert.equal(s.ops().includes('capture.window'), captured, JSON.stringify(reading));
    assert.equal(imagePosts(s.posts).some((b) => 'jpeg_base64' in b), captured, JSON.stringify(reading));
  }
});

test('image request: screenshots off reports permission_denied without capturing', async () => {
  const s = await running({ policy: TEXT_ON });
  await s.request('image');
  assert.ok(!s.ops().includes('capture.window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }]);
});

test('image request: a blocked window reports permission_denied without capturing or its url host', async () => {
  const s = await running({ policy: ALL_ON, blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.com'] }) });
  await s.beat(sample({ front: win({ urlHost: 'bank.com' }) }));
  await s.request('image');
  assert.ok(!s.ops().includes('capture.window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }]);
});

test('image request: a window not on screen reports window_gone', async () => {
  const s = await running({ policy: ALL_ON });
  await s.request('image', 999);
  assert.ok(s.logs.includes('CAPTURE request_dropped id=r1 reason=no_window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 999, url_host: null, error: 'window_gone' }]);
});

test('image request: capture errors and a helper timeout are reported as agentd failures', async () => {
  for (const [code, failure] of [['permission_denied', 'permission_denied'], ['window_gone', 'window_gone'],
    ['too_large', 'capture_failed'], ['helper_timeout', 'capture_failed']]) {
    const s = await running({ policy: ALL_ON, helper: { 'capture.window': err(code!) } });
    await s.request('image');
    assert.ok(s.logs.includes(`CAPTURE request_failed id=r1 mode=image error=${code}`));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: failure }]);
    assert.equal(s.c.ownCaptureRecent(), true);
  }
});

test('image request: a background browser window reads as unknown, whatever it showed while in front', async () => {
  const chrome = { window_id: 90, pid: 900, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'Docs',
    app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': list(TEXTEDIT, chrome) } });
  await s.beat(sample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90, title: 'Docs',
    urlHost: 'allowed.com' }) }));
  await s.beat();
  await s.beat();
  await s.request('image', 90);
  assert.ok(!s.ops().includes('capture.window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }]);
});

test('image request: the window changed after the capture is reported, the image is not sent', async () => {
  let calls = 0;
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': () => (calls++ === 0 ? list(TEXTEDIT) : list({ ...TEXTEDIT, pid: 703 })) } });
  await s.request('image');
  assert.ok(s.logs.includes('CAPTURE image_dropped id=r1 reason=window_gone'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'window_gone' }]);
});

// ---- OCR requests

test('ocr request: the helper recognizes the window and the text is posted redacted, source ocr', async () => {
  const s = await running({ policy: ALL_ON, helper: { 'ocr.recognize': ok({ text: 'mail a@b.com', languages: ['en-US'],
    lines: [{ text: 'mail a@b.com', bounds: { x: 0, y: 0, width: 1, height: 0.5 } }] }) } });
  await s.request('ocr');
  const [body] = textPosts(s.posts);
  assert.equal(body?.text, 'mail [邮箱已遮蔽]');
  assert.equal(body?.snapshot_id, 'ocr-snap');
  assert.deepEqual(body?.nodes, [{ id: 0, parent: -1, role: 'OCRText', value: 'mail [邮箱已遮蔽]', bounds: [0, 0.5, 1, 0.5] }]);
  assert.ok(!JSON.stringify(textPosts(s.posts)).includes('a@b.com'));
});

test('ocr request: runs with text consent and screenshots off, never without text consent', async () => {
  const s = await running({ policy: { ...ALL_ON, allowImages: false } });
  await s.request('ocr');
  assert.equal(textPosts(s.posts)[0]?.source, 'ocr');
  const t = await running({ policy: { ...ALL_ON, allowText: false } });
  await t.request('ocr');
  assert.ok(!t.ops().includes('ocr.recognize'));
});

test('ocr request: not allowed at the status level, nor for a window behind at the focused level', async () => {
  const s = await running({ policy: { ...ALL_ON, level: 'status' } });
  await s.request('ocr');
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=local_policy'));
  const f = await running({ policy: { ...ALL_ON, level: 'focused' } });
  await f.request('ocr', 77);
  assert.ok(f.logs.includes('CAPTURE request_blocked id=r1 reason=local_policy'));
  assert.ok(!f.ops().includes('ocr.recognize'));
});

test('ocr request: a helper failure is reported to agentd, its message logged once per code; ocr_unavailable turns OCR off for 10 minutes or until the helper restarts', async () => {
  const t = await running({ policy: ALL_ON, helper: { 'ocr.recognize': { ok: false, error: { code: 'ocr_unavailable', message: 'no Vision language' } } as HelperAnswer } });
  const ocrs = () => t.ops().filter((op) => op === 'ocr.recognize').length;
  await t.request('ocr', 640, 'judge', 'r1');
  assert.ok(t.logs.includes('CAPTURE request_failed id=r1 mode=ocr error=ocr_unavailable message=no Vision language'), t.logs.join('\n'));
  assert.deepEqual(imagePosts(t.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'capture_failed' }]);
  await t.request('ocr', 640, 'judge', 'r2');
  assert.equal(ocrs(), 1, 'off after ocr_unavailable');
  assert.deepEqual(imagePosts(t.posts).map((b) => [b.request_id, b.error]), [['r1', 'capture_failed'], ['r2', 'capture_failed']]);
  await t.advance(600_000);
  await t.request('ocr', 640, 'judge', 'r3');
  assert.equal(ocrs(), 2, 'on again after 10 minutes');
  assert.ok(t.logs.includes('CAPTURE request_failed id=r3 mode=ocr error=ocr_unavailable'), 'the message only once');
  t.c.helper(false);
  t.c.helper(true);
  await t.beat();
  t.helper['ocr.recognize'] = err('helper_timeout');
  await t.request('ocr', 640, 'judge', 'r4');
  assert.equal(ocrs(), 3, 'on again with a new helper');
  await t.request('ocr', 640, 'judge', 'r5');
  assert.equal(ocrs(), 4, 'other failures do not turn OCR off');
  assert.deepEqual(imagePosts(t.posts).at(-1), { request_id: 'r5', window_id: 640, url_host: null, error: 'capture_failed' });
});

// ---- look_window text requests

test('look_window: the named window’s AX text by its bounds, front or not', async () => {
  const s = await running({ policy: WINDOW_TEXT });
  await s.request('text', 77, 'look_window');
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.window_text')?.[1],
    { pid: 800, level: 'window', window_bounds: { x: 40, y: 60, width: 900, height: 700 } });
  const [body] = textPosts(s.posts);
  assert.equal(body?.request_id, 'r1');
  assert.equal(body?.window_id, 77);
  assert.equal(body?.app, 'Notes');
});

test('look_window: at the focused level only the front window is read, and only its focused part', async () => {
  const s = await running();
  await s.request('text', 77, 'look_window');
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'permission_denied' }]);
  const t = await running();
  await t.request('text', 640, 'look_window');
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.window_text')?.[1],
    { pid: 702, level: 'focused', window_bounds: { x: 0, y: 25, width: 800, height: 600 } });
  assert.equal(textPosts(t.posts)[0]?.request_id, 'r1');
});

test('look_window: a window listed without its title is refused while a title rule exists', async () => {
  const s = await running({ policy: WINDOW_TEXT, blacklist: parseBlacklist({ mode: 'deny', title_patterns: ['^Private'] }),
    helper: { 'windows.list': list(TEXTEDIT, { ...NOTES, title: null }) } });
  await s.request('text', 77, 'look_window');
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'permission_denied' }]);
});

test('look_window: every refusal is reported so agentd can ask for an image', async () => {
  const cases: [Parameters<typeof setup>[0], string][] = [
    [{ helper: { 'windows.list': list(TEXTEDIT) } }, 'window_gone'],
    [{ policy: contextPolicy({}) }, 'permission_denied'],
    [{ blacklist: parseBlacklist({ mode: 'deny', app_names: ['notes'] }) }, 'permission_denied'],
    [{ helper: { 'permissions.status': ok({ accessibility: 'denied' }) } }, 'ax_unavailable'],
    [{ helper: { 'ax.window_text': axText('', { matched: false }) } }, 'ax_unavailable'],
    [{ helper: { 'ax.window_text': err('helper_timeout') } }, 'ax_unavailable'],
    [{ helper: { 'ax.window_text': axText('  \n') } }, 'ax_empty'],
  ];
  for (const [o, failure] of cases) {
    const s = await running({ policy: WINDOW_TEXT, ...o });
    await s.request('text', 77, 'look_window');
    assert.ok(s.logs.includes(`CAPTURE request_blocked id=r1 reason=${failure}`), failure);
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: failure }], failure);
    assert.equal(textPosts(s.posts).length, 0);
  }
});

test('look_window and text requests: while the last beat is locked or asleep nothing is read; look_window reports permission_denied', async () => {
  for (const over of [{ locked: true }, { asleep: true }]) {
    const s = await running({ policy: WINDOW_TEXT });
    await s.beat(sample(over));
    s.requests.length = s.posts.length = s.logs.length = 0;
    await s.request('text', 77, 'look_window');
    await s.request('text', 640, 'judge', 'r2');
    assert.ok(!s.ops().includes('ax.window_text'), JSON.stringify(over));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'permission_denied' }]);
    assert.ok(s.logs.includes('CAPTURE request_blocked id=r2 reason=screen_off'), JSON.stringify(s.logs));
  }
});

// ---- the window's text area

const node = (id: number, parent: number, bounds: number[] | null, label: string | null = null, value: string | null = null) =>
  ({ id, parent, role: 'AXStaticText', label, value, selection: null, bounds });
const WIDE = { x: 100, y: 50, width: 1600, height: 1000 };

test('text area: a sidebar column of text over a blank body covers little of the window', () => {
  // The window and its split group are containers: their labels are not text on screen.
  const nodes = [node(0, -1, [100, 50, 1600, 1000], 'Map'), node(1, 0, [100, 50, 1600, 1000], 'split')];
  for (let i = 0; i < 40; i++) nodes.push(node(2 + i, 1, [100, 50 + i * 25, 240, 20], null, `place ${i}`));
  const ratio = textAreaRatio(nodes, WIDE);
  assert.ok(ratio !== null && ratio < 0.2, String(ratio));
});

test('text area: a window full of text nodes covers most of it', () => {
  const nodes = [node(0, -1, [100, 50, 1600, 1000], 'Doc')];
  for (let i = 0; i < 50; i++) nodes.push(node(1 + i, 0, [100, 50 + i * 20, 1600, 20], `line ${i}`));
  const ratio = textAreaRatio(nodes, WIDE);
  assert.ok(ratio !== null && ratio > 0.9, String(ratio));
});

test('text area: a node box is cut to the window, and a node outside it counts for nothing', () => {
  const nodes = [node(0, -1, [-900, -950, 1800, 1500], null, 'big'), node(1, -1, [2000, 2000, 500, 500], null, 'outside')];
  const ratio = textAreaRatio(nodes, WIDE);
  assert.ok(ratio !== null && Math.abs(ratio - 0.25) < 0.02, String(ratio));
});

test('text area: none without node bounds; a node without text covers nothing', () => {
  assert.equal(textAreaRatio([node(0, -1, null, 'text')], WIDE), null);
  assert.equal(textAreaRatio([], WIDE), null);
  assert.equal(textAreaRatio([node(0, -1, [100, 50, 1600, 1000], ' ', '')], WIDE), 0);
});

test('text area: sent with a whole-window read and its window area, never with a focused read or OCR', async () => {
  const s = await running({ policy: WINDOW_TEXT });
  await s.request('text', 77, 'look_window');
  const [body] = textPosts(s.posts);
  assert.equal(body?.window_area, 900 * 700);
  assert.ok(typeof body?.text_area_ratio === 'number' && body.text_area_ratio < 0.05, String(body?.text_area_ratio));
  const t = await running();
  await t.request('text', 640, 'look_window');
  assert.ok(!('text_area_ratio' in (textPosts(t.posts)[0] ?? {})));
  const u = await running({ policy: ALL_ON });
  await u.request('ocr');
  const [ocr] = textPosts(u.posts);
  assert.equal(ocr?.source, 'ocr');
  assert.ok(!('text_area_ratio' in ocr!) && !('window_area' in ocr!));
});

test('text area: each read is one whole read, measured over the nodes it read, even when the helper truncated it', async () => {
  const s = await running({ policy: WINDOW_TEXT });
  s.helper['ax.window_text'] = () => axText('0 window TextEdit\n\t1 static text, Value: half', {
    nodes: [{ id: 0, parent: -1, role: 'AXWindow', native_role: 'AXWindow', label: 'TextEdit', bounds: { x: 0, y: 25, width: 800, height: 600 } },
      { id: 1, parent: 0, role: 'AXStaticText', native_role: 'AXStaticText', value: 'half', bounds: { x: 0, y: 25, width: 800, height: 300 } }],
    coverage: { status: 'truncated', scope: 'visible_window', reasons: ['char_budget'], captured_nodes: 2, captured_chars: 40 } });
  await s.request('text', 640, 'judge', 'r1');
  await s.beat();
  await s.beat();
  await s.request('text', 640, 'judge', 'r2');
  await s.beat();
  await s.beat();
  const reads = s.requests.filter(([op]) => op === 'ax.window_text');
  assert.ok(reads.length >= 2 && reads.every(([, p]) => !('cursor' in p)), 'no read continues another');
  const [first, second] = textPosts(s.posts);
  for (const [post, id] of [[first, 'r1'], [second, 'r2']] as const) {
    assert.equal(post?.request_id, id);
    assert.equal(post?.window_area, 800 * 600);
    // The window node has a child, so only the half-height text counts.
    assert.ok(typeof post?.text_area_ratio === 'number' && Math.abs(post.text_area_ratio - 0.5) < 0.03, String(post?.text_area_ratio));
  }
});

test('text area: an automatic whole-window read is one read, measured against the front window\'s bounds even when truncated', async () => {
  const s = setup({ policy: WINDOW_TEXT });
  s.helper['ax.window_text'] = () => axText('hello', {
    coverage: { status: 'truncated', scope: 'visible_window', reasons: ['char_budget'], captured_nodes: 1, captured_chars: 5 } });
  s.c.start('automatic');
  const front = sample({ frontBounds: { x: 0, y: 25, width: 800, height: 600 } });
  await s.beat(front);
  await s.beat(front);
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.window_text')?.[1], { pid: 702, level: 'window' });
  const [body] = textPosts(s.posts);
  assert.equal(body?.request_id, null);
  assert.equal(body?.window_area, 800 * 600);
  assert.equal(typeof body?.text_area_ratio, 'number');
});

// ---- automatic reads

test('automatic: the front app is watched for value, title and focus and its text posted without a request id', async () => {
  const s = setup();
  s.c.start('automatic');
  await s.beat();
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.watch')?.[1], { watch_id: 'shared', pid: 702, notifications: ['focus', 'title', 'value'] });
  assert.equal(textPosts(s.posts).length, 0, 'waits for the beat after the read');
  await s.beat();
  const [body] = textPosts(s.posts);
  assert.equal(body?.request_id, null);
  assert.equal(body?.source, 'ax');
  assert.ok(s.logs.includes('CAPTURE text window=640 source=ax chars=5 result=accepted'));
});

test('automatic: an unchanged window is read again only on an AX notification of the shared watch, its same text not posted twice', async () => {
  const s = await running();
  await s.advance(60_000);
  await s.beat();
  assert.equal(s.reads(), 0, 'no repeating read');
  s.notify({ watch_id: 'other', pid: 702, notification: 'value' });
  await s.advance(5000);
  assert.equal(s.reads(), 0, 'another watch’s notification');
  s.notify({ pid: 702, notification: 'value' });
  await s.advance(1000);
  assert.equal(s.reads(), 0, '2 s after the notification');
  await s.advance(1001);
  assert.equal(s.reads(), 1);
  await s.beat();
  assert.equal(textPosts(s.posts).length, 0, 'unchanged text is not sent twice');
});

test('automatic: a window that keeps notifying with the same text is read after 5, 10, 20, then 60 s, forces no beat, and its skips are counted once a minute', async () => {
  const s = await running();
  const refreshes = s.refreshes();
  const readsAt: number[] = [];
  for (let t = 1; t <= 120; t++) {
    const before = s.reads();
    s.notify({ pid: 702, notification: 'value' });
    await s.advance(1000);
    if (s.reads() > before) readsAt.push(t);
  }
  assert.deepEqual(readsAt, [5, 15, 35, 95]);
  assert.equal(s.refreshes(), refreshes, 'an unchanged read asks for no attention beat');
  assert.ok(!s.logs.some((l) => l.includes('result=skipped')), s.logs.join('\n'));
  assert.deepEqual(s.logs.filter((l) => l.startsWith('CAPTURE text skipped')), ['CAPTURE text skipped n=4']);
});

test('automatic: a key press or another window starts the gap over at 5 s', async () => {
  const s = await running();
  const readAfter = async () => {
    for (let t = 1; t <= 60; t++) {
      const before = s.reads();
      s.notify({ pid: 702, notification: 'value' });
      await s.advance(1000);
      if (s.reads() > before) return t;
    }
    return null;
  };
  assert.equal(await readAfter(), 5);
  assert.equal(await readAfter(), 10);
  const typed = { idles: { key: 0.5, pointer: 9, scroll: 9, click: 9 }, keys10s: 3, keys60s: 3, clicks10s: 0, scrolls30s: 0, moves10s: 0,
    switches60s: 0, nearClicks10s: null };
  await s.beat(sample({ input: typed }));
  assert.equal(await readAfter(), 5, 'after a key press');
  assert.equal(await readAfter(), 10);
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(await readAfter(), 5, 'after another window');
});

test('automatic: a key press moves a read already waiting out the 60 s gap to the 5 s gap', async () => {
  const s = await running();
  for (let t = 1; t <= 95; t++) {
    s.notify({ pid: 702, notification: 'value' });
    await s.advance(1000);
  }
  const reads = s.reads();
  s.notify({ pid: 702, notification: 'value' });
  await s.advance(1000);
  const typed = { idles: { key: 0.5, pointer: 9, scroll: 9, click: 9 }, keys10s: 3, keys60s: 3, clicks10s: 0, scrolls30s: 0, moves10s: 0,
    switches60s: 0, nearClicks10s: null };
  await s.beat(sample({ input: typed }));
  let at: number | null = null;
  for (let t = 1; t <= 60 && at === null; t++) {
    s.notify({ pid: 702, notification: 'value' });
    await s.advance(1000);
    if (s.reads() > reads) at = t;
  }
  assert.equal(at, 4, '5 s after the last read');
});

test('automatic: no reads while agentd\'s answer says the user is away; the absence ending reads at once', async () => {
  const s = await running();
  s.state.user = { ...NO_ANSWER, presence: 'away', stage: 'offstage', absence: { id: '1795280400000-1', since: 0 } };
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 0, 'away, even for another window');
  s.state.user = NO_ANSWER;
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1, 'back');
});

test('automatic: while agentd\'s answer says paused the watch stops and nothing is read; reads again once it is not', async () => {
  const s = await running();
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.beat();
  assert.deepEqual(s.requests.at(-1), ['ax.watch', { watch_id: 'shared', pid: null, notifications: [] }]);
  s.notify({ pid: 702, notification: 'value' });
  await s.advance(5000);
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  await s.advance(5000);
  assert.equal(s.reads(), 0);
  s.state.user = NO_ANSWER;
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1, 'resumed');
});

test('requests: while agentd\'s answer says paused none is executed; each is reported permission_denied', async () => {
  const s = await running({ policy: ALL_ON });
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.request('text', 640, 'judge', 'r1');
  await s.request('ocr', 640, 'judge', 'r2');
  await s.request('image', 640, 'judge', 'r3');
  await s.request('text', 77, 'look_window', 'r4');
  assert.deepEqual(s.ops(), []);
  assert.deepEqual(imagePosts(s.posts).map((b) => [b.request_id, b.error]),
    [['r1', 'permission_denied'], ['r2', 'permission_denied'], ['r3', 'permission_denied'], ['r4', 'permission_denied']]);
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r1 reason=paused'));
});

test('requests: a pause during the window lookup or a read drops the request before its next read; it is reported permission_denied', async () => {
  const PAUSED = { ...NO_ANSWER, paused: true };
  for (const [mode, reason, read] of [['image', 'judge', 'capture.window'], ['ocr', 'judge', 'ocr.recognize'], ['text', 'judge', 'ax.window_text'],
    ['text', 'look_window', 'ax.window_text']]) {
    const s = await running({ policy: ALL_ON });
    s.helper['windows.list'] = () => { s.state.user = PAUSED; return list(TEXTEDIT, NOTES); };
    await s.request(mode!, 640, reason, 'r1');
    assert.ok(!s.ops().includes(read!), `${mode} ${reason}: ${s.ops()}`);
    assert.deepEqual(s.posts.map(([path, b]) => [path, b.request_id, b.error]), [['/context/image', 'r1', 'permission_denied']], `${mode} ${reason}`);
    assert.ok(s.logs.includes('CAPTURE request_dropped id=r1 reason=paused'), `${mode} ${reason}: ${s.logs}`);
  }
  for (const [mode, reason, read] of [['image', 'judge', 'capture.window'], ['ocr', 'judge', 'ocr.recognize'], ['text', 'judge', 'ax.window_text'],
    ['text', 'look_window', 'ax.window_text']]) {
    const s = await running({ policy: ALL_ON });
    const answer = s.helper[read!] as HelperAnswer;
    s.helper[read!] = () => { s.state.user = PAUSED; return answer; };
    await s.request(mode!, 640, reason, 'r2');
    await s.beat();
    await s.beat();
    const ops = s.ops(), reads = ['windows.list', 'capture.window', 'ocr.recognize', 'ax.window_text'];
    assert.deepEqual(ops.slice(ops.indexOf(read!) + 1).filter((op) => reads.includes(op)), [], `${mode} ${reason}: ${ops}`);
    assert.deepEqual(s.posts.map(([path, b]) => [path, b.request_id, b.error]), [['/context/image', 'r2', 'permission_denied']], `${mode} ${reason}`);
    assert.ok(s.logs.includes('CAPTURE request_dropped id=r2 reason=paused'), `${mode} ${reason}: ${s.logs}`);
  }
});

test('automatic: after a pause the front window is read afresh, its same text sent again', async () => {
  const s = await running();
  assert.equal(textPosts(s.posts).length, 0);
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.beat();
  s.state.user = NO_ANSWER;
  await s.beat();
  assert.equal(s.reads(), 1);
  await s.beat();
  assert.equal(textPosts(s.posts)[0]?.text, 'hello');
});

test('automatic: a scheduled read does not fire and a read in flight is not posted once agentd\'s answer says paused', async () => {
  const s = await running();
  s.notify({ pid: 702, notification: 'value' });
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.advance(5000);
  assert.equal(s.reads(), 0, 'scheduled read');
  s.state.user = NO_ANSWER;
  let release: (a: HelperAnswer) => void = () => {};
  s.helper['ax.window_text'] = () => new Promise((resolve) => { release = resolve; });
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1);
  s.state.user = { ...NO_ANSWER, paused: true };
  release(axText('secret'));
  await settle(30);
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(textPosts(s.posts).length, 0, 'in flight');
});

test('automatic: nothing without window text consent, locked, or for a blocked front window', async () => {
  for (const [o, s0] of [
    [{ policy: contextPolicy({}) }, sample()],
    [{ policy: { ...TEXT_ON, level: 'status' as const } }, sample()],
    [{}, sample({ locked: true })],
    [{}, sample({ secureInput: true })],
    [{}, sample({ frontIncognito: null })],
    [{ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }) }, sample()],
  ] as [Parameters<typeof setup>[0], AttentionSample][]) {
    const s = setup(o);
    s.c.start('automatic');
    await s.beat(s0);
    await s.beat(s0);
    assert.ok(!s.ops().includes('ax.window_text'));
    assert.ok(!s.requests.some(([op, p]) => op === 'ax.watch' && p.pid !== null));
    assert.equal(s.posts.filter(([p]) => p === '/context/text').length, 0);
  }
});

test('automatic: without the Accessibility permission (no watch) nothing is read', async () => {
  const s = setup({ helper: { 'ax.watch': err('permission_denied') } });
  s.c.start('automatic');
  await s.beat();
  await s.beat();
  assert.ok(s.logs.includes('CAPTURE ax.watch failed pid=702 code=permission_denied'));
  assert.ok(!s.ops().includes('ax.window_text'));
});

test('automatic: start asks for a beat; stop ends the watch and the reads', async () => {
  const s = setup();
  s.c.start('automatic');
  assert.equal(s.refreshes(), 1);
  await s.beat();
  s.c.stop();
  await settle(30);
  assert.deepEqual(s.requests.at(-1), ['ax.watch', { watch_id: 'shared', pid: null, notifications: [] }]);
  await s.beat(sample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1);
});

// ---- look and selection

test('look: POST /look with the front title', async () => {
  const s = await running();
  assert.deepEqual(await s.c.look(), { title: 'notes.txt', result: { kind: 'requested', requestId: 'look-1' } });
  assert.deepEqual(s.posts.at(-1), ['/look', {}]);
});

test('selection: the selected text of the front app, else the first clipboard item', async () => {
  const s = await running({ helper: { 'ax.selected_text': ok({ text: 'picked' }) } });
  assert.deepEqual(await s.c.readSelection(),
    { decision: { kind: 'read', read: { source: 'selection', text: 'picked', truncated: false } }, app: 'TextEdit' });
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.selected_text')?.[1], { pid: 702 });
  assert.ok(!s.ops().includes('clipboard.read'));
  s.helper['ax.selected_text'] = ok({ text: null });
  s.helper['clipboard.read'] = ok({ items: [{ types: ['public.utf8-plain-text'], text: 'copied' }], concealed: false, truncated: false });
  assert.deepEqual((await s.c.readSelection()).decision, { kind: 'read', read: { source: 'clipboard', text: 'copied', truncated: false } });
  assert.deepEqual(s.requests.find(([op]) => op === 'clipboard.read')?.[1], { first_only: true });
  assert.ok(s.logs.includes('SELECTION read source=clipboard chars=6 truncated=false'));
});

test('selection: secure input, incognito and the blacklist refuse before reading the selection or the clipboard', async () => {
  const cases: [Parameters<typeof setup>[0], AttentionSample, string][] = [
    [{ helper: { 'attention.sample': ok({ secure_input: true }) } }, sample(), '当前处于安全输入状态，未读取内容'],
    [{}, sample({ frontIncognito: true }), '当前为无痕浏览器窗口，未读取内容'],
    [{ blacklist: parseBlacklist({ mode: 'deny', app_names: ['TextEdit'] }) }, sample(), '当前窗口位于排除名单内，未读取内容'],
    [{ helper: { 'attention.sample': ok({ secure_input: false, front: null }) } }, sample({ front: null }), '未检测到有效前台窗口，未读取内容'],
  ];
  for (const [o, s0, message] of cases) {
    const s = setup(o);
    await s.beat(s0);
    assert.deepEqual((await s.c.readSelection()).decision, { kind: 'refused', message });
    assert.ok(!s.ops().includes('ax.selected_text') && !s.ops().includes('clipboard.read'));
  }
});

const CHROME_FRONT = (windowId: number) => ({ pid: 900, name: 'Google Chrome', app_id: 'com.google.Chrome',
  window: { window_id: windowId, pid: 900, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: null, app_name: 'Google Chrome',
    app_id: 'com.google.Chrome' } });
const chromeWindow = (windowId: number) => win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId, title: null,
  urlHost: 'example.com' });

test('selection: the window in front when the hotkey is pressed decides, not the last beat', async () => {
  const s = setup({ helper: { 'attention.sample': ok({ secure_input: false, front: CHROME_FRONT(91) }),
    'ax.selected_text': ok({ text: 'secret' }), 'clipboard.read': ok({ items: [{ types: ['public.utf8-plain-text'], text: 'copied' }] }) } });
  await s.beat(sample({ front: chromeWindow(90), frontIncognito: false }));
  const pending = s.c.readSelection();
  await settle(30);
  await s.beat(sample({ front: chromeWindow(91), frontIncognito: true }));
  assert.deepEqual((await pending).decision, { kind: 'refused', message: '当前为无痕浏览器窗口，未读取内容' });
  assert.ok(!s.ops().includes('ax.selected_text') && !s.ops().includes('clipboard.read'));
  const t = setup({ helper: { 'attention.sample': ok({ secure_input: false, front: CHROME_FRONT(91) }) } });
  await t.beat(sample({ front: chromeWindow(90), frontIncognito: false }));
  const unconfirmed = t.c.readSelection();
  await settle(30);
  await t.advance(2500);
  assert.equal((await unconfirmed).decision.kind, 'refused');
  assert.ok(!t.ops().includes('ax.selected_text') && !t.ops().includes('clipboard.read'));
});

test('selection: the front window is checked again before the clipboard is read', async () => {
  const s = setup({ helper: { 'clipboard.read': ok({ items: [{ types: ['public.utf8-plain-text'], text: 'copied' }] }) } });
  s.helper['ax.selected_text'] = () => {
    s.helper['attention.sample'] = ok({ secure_input: true, front: TEXTEDIT_FRONT });
    return ok({ text: null });
  };
  await s.beat();
  assert.deepEqual((await s.c.readSelection()).decision, { kind: 'refused', message: '当前处于安全输入状态，未读取内容' });
  assert.ok(!s.ops().includes('clipboard.read'));
});
