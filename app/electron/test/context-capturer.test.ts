// The screen context loop (src/main/context/): its request handling, automatic reads, failure
// reports and selection reads, on a fake platform helper, a fake agentd, fake attention beats and a fake clock. Nothing here reads the real
// system's windows, screen or clipboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type AttentionWindow, type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';
import { type AgentdReply, type ContextPolicy, contextPolicy } from '../src/common/screen-context.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { NO_ANSWER, type UserAnswer } from '../src/main/attention/sampler.ts';
import { ContextCapturer, type ContextPorts } from '../src/main/context/capturer.ts';
import { settle } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const win = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});

function sample(over: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: win(), frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null,
    secureInput: false, fullscreen: false, cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null,
    frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null, ...over,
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
const ALL_ON: ContextPolicy = { allowText: true, allowImages: true, allowBackgroundImages: true, level: 'window', redact: true };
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
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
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
      return { status: 200, body: {} };
    },
    say: async () => ({ status: 0, body: null }),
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
    aware: () => true,
  };
  const c = new ContextCapturer(ports);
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
  let resume!: (result: FakeAnswer) => void;
  s.helper['windows.list'] = () => new Promise<FakeAnswer>(done => { resume = done; });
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

test('secure input the helper does not know is asked once more; only a known false lets a picture, a text, a look or a selection out', async () => {
  const entries: [string, (s: Awaited<ReturnType<typeof running>>) => Promise<boolean>][] = [
    ['image', async (s) => { await s.request('image'); return imagePosts(s.posts).some((b) => 'jpeg_base64' in b); }],
    ['text', async (s) => { await s.request('text'); await s.beat(); await s.beat(); return textPosts(s.posts).some((b) => 'text' in b); }],
    ['look', async (s) => 'window' in await s.c.lookTarget()],
    ['selection', async (s) => (await s.c.readSelection()).decision.kind === 'read'],
  ];
  const wrong: string[] = [];
  for (const { answers, known } of SECURE_READINGS) {
    for (const [entry, leaves] of entries) {
      const s = await running({ policy: ALL_ON, helper: { 'ax.selected_text': ok({ text: 'balance' }) } });
      const next = secureAnswers(answers);
      s.helper['attention.sample'] = () => ok({ ts: 0, locked: false, secure_input: next(), front: TEXTEDIT_FRONT });
      if (await leaves(s) !== known) wrong.push(`${entry} ${JSON.stringify(answers)}`);
    }
  }
  assert.deepEqual(wrong, [], `${wrong.length} of ${SECURE_READINGS.length * entries.length} combinations`);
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

/** Google Chrome in front, and a beat of it on `host`. */
const CHROME = { ...TEXTEDIT, window_id: 90, pid: 900, title: 'Docs', app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
const chromeOn = (urlHost: string) => sample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90,
  title: 'Docs', urlHost }) });
const CHROME_FRONT = { 'windows.list': list(CHROME),
  'attention.sample': ok({ ts: 0, locked: false, secure_input: false, front: { pid: 900, name: 'Google Chrome', app_id: 'com.google.Chrome', window: CHROME } }) };
const NO_BANK = parseBlacklist({ mode: 'deny', domains: ['bank.com'] });

test('image request: a browser picture is sent only once a beat after the capture shows the same page', async () => {
  for (const [host, body] of [['docs.com', { url_host: 'docs.com', jpeg_base64: 'SlBFRw==' }],
    ['bank.com', { url_host: null, error: 'permission_denied' }], [null, { url_host: null, error: 'permission_denied' }]] as const) {
    const s = await running({ policy: { ...ALL_ON, allowText: false }, blacklist: NO_BANK, helper: CHROME_FRONT });
    await s.beat(chromeOn('docs.com'));
    await s.request('image', 90, 'look');
    assert.ok(s.ops().includes('capture.window'));
    assert.deepEqual(s.posts, [], 'the last beat may be of the tab before');
    await (host === null ? s.advance(2500) : s.beat(chromeOn(host)));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, ...body }]);
  }
});

// ---- OCR requests

test('ocr request: the helper recognizes the window and the text is posted redacted, source ocr', async () => {
  const s = await running({ policy: ALL_ON, helper: { 'ocr.recognize': ok({ text: 'mail a@b.com', languages: ['en-US'],
    lines: [{ text: 'mail a@b.com', bounds: { x: 0, y: 0, width: 1, height: 0.5 } }] }) } });
  await s.request('ocr');
  const [body] = textPosts(s.posts);
  assert.equal(body?.text, 'mail [已遮蔽:邮箱]');
  assert.equal(body?.snapshot_id, 'ocr-snap');
  assert.deepEqual(body?.nodes, [{ id: 0, parent: -1, role: 'OCRText', value: 'mail [已遮蔽:邮箱]', bounds: [0, 0.5, 1, 0.5] }]);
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

test('image request: one she was asked for needs 附带截图, one of the background 后台截图', async () => {
  for (const [reason, allowed] of [['look', 'allowImages'], ['look_window', 'allowImages'], ['judge', 'allowBackgroundImages'],
    ['observation_refresh', 'allowBackgroundImages']] as const) {
    const on = await running({ policy: { ...ALL_ON, allowImages: false, allowBackgroundImages: false, [allowed]: true } });
    await on.request('image', 640, reason);
    assert.ok(on.ops().includes('capture.window'), reason);
    const other = await running({ policy: { ...ALL_ON, [allowed]: false } });
    await other.request('image', 640, reason);
    assert.ok(!other.ops().includes('capture.window'), reason);
  }
});

// ---- look_window text requests

test('look_window: a window listed without its title is refused while a title rule exists', async () => {
  const s = await running({ policy: WINDOW_TEXT, blacklist: parseBlacklist({ mode: 'deny', title_patterns: ['^Private'] }),
    helper: { 'windows.list': list(TEXTEDIT, { ...NOTES, title: null }) } });
  await s.request('text', 77, 'look_window');
  assert.ok(!s.ops().includes('ax.window_text'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'permission_denied' }]);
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

// ---- automatic reads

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
    const answer = s.helper[read!] as FakeAnswer;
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

test('automatic: a scheduled read does not fire and a read in flight is not posted once agentd\'s answer says paused', async () => {
  const s = await running();
  s.notify({ pid: 702, notification: 'value' });
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.advance(5000);
  assert.equal(s.reads(), 0, 'scheduled read');
  s.state.user = NO_ANSWER;
  let release: (a: FakeAnswer) => void = () => {};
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

test('automatic: a watch refused without Accessibility is asked again once it is granted, never on each beat while it is not', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ accessibility: 'denied' }), 'ax.watch': err('permission_denied') } });
  const watches = () => s.requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 702).length;
  s.c.start('automatic');
  await s.beat();
  assert.equal(watches(), 1);
  for (const title of ['a.txt', 'b.txt', 'c.txt']) await s.beat(sample({ front: win({ title }) }));
  assert.equal(watches(), 1, 'denied: not asked again on each beat');
  s.helper['permissions.status'] = ok({ accessibility: 'granted' });
  s.helper['ax.watch'] = (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id });
  await s.beat(sample({ front: win({ title: 'd.txt' }) }));
  assert.equal(watches(), 2, 'granted, the same app in front');
  assert.equal(s.reads(), 1);
});

test('automatic: a watch refused with Accessibility granted is asked again on the same app after a growing wait', async () => {
  const s = setup({ helper: { 'ax.watch': err('ax_error') } });
  const watches = () => s.requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 702).length;
  s.c.start('automatic');
  await s.beat();
  await s.beat(sample({ front: win({ title: 'a.txt' }) }));
  assert.equal(watches(), 1, 'not before the wait');
  await s.advance(5000);
  await s.beat(sample({ front: win({ title: 'b.txt' }) }));
  assert.equal(watches(), 2);
  await s.advance(5000);
  await s.beat(sample({ front: win({ title: 'c.txt' }) }));
  assert.equal(watches(), 2, 'the wait doubles');
  s.helper['ax.watch'] = (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id });
  await s.advance(5000);
  await s.beat(sample({ front: win({ title: 'd.txt' }) }));
  assert.equal(watches(), 3);
  assert.equal(s.reads(), 1);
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

// ---- look and selection

test('look: a browser window is judged by a beat of now, not by the last one of the same window id', async () => {
  const s = setup({ policy: ALL_ON, blacklist: NO_BANK, helper: CHROME_FRONT });
  const window = { window_id: 90, pid: 900, app: 'Google Chrome', bundle_id: 'com.google.Chrome', title: 'Docs' };
  for (const [host, target] of [['bank.com', { why: 'blacklisted' }], ['docs.com', { title: 'Docs', window }]] as const) {
    await s.beat(chromeOn('docs.com'));
    const asked = s.c.lookTarget();
    await settle(30);
    await s.beat(chromeOn(host));
    assert.deepEqual(await asked, target);
  }
});

test('text, a recognized picture and a selection of a browser are judged by a beat of now, not by the last one of the same window id', async () => {
  const helper = { ...CHROME_FRONT, 'ax.selected_text': ok({ text: 'balance' }) };
  for (const [host, sent] of [['docs.com', 1], ['bank.com', 0]] as const) {
    for (const [mode, reason] of [['text', 'look_window'], ['ocr', 'look']] as const) {
      const s = await running({ policy: ALL_ON, blacklist: NO_BANK, helper });
      s.c.start('manual');
      await s.beat(chromeOn('docs.com'));
      await s.request(mode, 90, reason);
      await s.beat(chromeOn(host));
      assert.equal(textPosts(s.posts).filter((b) => b.request_id === 'r1').length, sent, `${mode} ${host}`);
    }
    const s = setup({ policy: ALL_ON, blacklist: NO_BANK, helper });
    await s.beat(chromeOn('docs.com'));
    const read = s.c.readSelection();
    for (let i = 0; i < 3; i++) {
      await settle(30);
      await s.beat(chromeOn(host));
    }
    assert.equal((await read).decision.kind, sent ? 'read' : 'refused', `selection ${host}`);
  }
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

test('selection: a password field that takes the focus while a browser is asked for its page refuses the read', async () => {
  const s = setup({ policy: ALL_ON, helper: { ...CHROME_FRONT, 'ax.selected_text': ok({ text: 'balance' }) } });
  const read = s.c.readSelection();
  await settle(30);
  await s.beat({ ...chromeOn('docs.com'), secureInput: true });
  await s.beat(chromeOn('docs.com'));
  assert.equal((await read).decision.kind, 'refused');
  assert.ok(!s.ops().includes('ax.selected_text'));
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
