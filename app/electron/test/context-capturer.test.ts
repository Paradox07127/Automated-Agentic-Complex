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
  const state = { policy: o.policy ?? TEXT_ON, user: NO_ANSWER as UserAnswer, blacklist: o.blacklist ?? NO_RULES, aware: true, reading: true };
  const requests: [string, Record<string, unknown>][] = [];
  const posts: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  const helper: Record<string, Answer> = {
    'windows.list': list(TEXTEDIT, NOTES),
    'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: TEXTEDIT_FRONT }),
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
    blacklist: () => state.blacklist,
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
    aware: () => state.aware,
    reading: () => state.reading,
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
  for (const reading of [{}, { secure_input: 'no' }, { secure_input: false, focus_clear: true }]) {
    const s = await running({ policy: ALL_ON });
    s.helper['attention.sample'] = (p) => p.guard_focus === true ? ok({ ts: 0, locked: false, front: TEXTEDIT_FRONT, ...reading })
      : ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: TEXTEDIT_FRONT });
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
      s.helper['attention.sample'] = () => {
        const secure = next();
        return ok({ ts: 0, locked: false, secure_input: secure, focus_clear: secure === false, front: TEXTEDIT_FRONT });
      };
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
  const s = await running({ policy: ALL_ON, blacklist: parseBlacklist({ mode: 'deny', domains: ['bank.com'] }),
    helper: { ...CHROME_FRONT, 'browser.front_tab': ok({ url_host: 'bank.com', incognito: false, window_id: CHROME.window_id }) } });
  await s.request('image', 90);
  assert.ok(!s.ops().includes('capture.window'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }]);
});

test('image and ocr requests: a background browser window reads as unknown, whatever it showed while in front or its browser answers', async () => {
  const chrome = { window_id: 90, pid: 900, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'Docs',
    app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
  for (const mode of ['image', 'ocr']) {
    // Chrome is the first browser window listed, behind TextEdit, and its browser answers a normal tab.
    const s = await running({ policy: ALL_ON, helper: { 'windows.list': list(chrome, TEXTEDIT), 'browser.front_tab': ok({ url_host: 'allowed.com', incognito: false, window_id: chrome.window_id }) } });
    await s.beat(sample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90, title: 'Docs',
      urlHost: 'allowed.com' }) }));
    await s.beat();
    await s.beat();
    s.requests.length = s.posts.length = 0;
    await s.request(mode, 90);
    assert.ok(!s.ops().includes('capture.window') && !s.ops().includes('ocr.recognize'), mode);
    assert.deepEqual(textPosts(s.posts), [], mode);
    if (mode === 'image') assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }]);
  }
});

test('image request: the window found excluded at the last check before the send is reported, the image is not sent', async () => {
  const s = await running({ policy: ALL_ON });
  // The second list after the capture is the one the queued send checks.
  let after = 0;
  s.helper['windows.list'] = () => {
    if (s.ops().includes('capture.window') && ++after === 2) s.state.blacklist = parseBlacklist({ mode: 'deny', app_names: ['TextEdit'] });
    return list(TEXTEDIT, NOTES);
  };
  await s.request('image');
  assert.equal(after, 2);
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }]);
});

test('image request: the window changed after the capture is reported, the image is not sent', async () => {
  let calls = 0;
  const s = await running({ policy: ALL_ON, helper: { 'windows.list': () => (calls++ === 0 ? list(TEXTEDIT) : list({ ...TEXTEDIT, pid: 703 })) } });
  await s.request('image');
  assert.ok(s.logs.includes('CAPTURE image_dropped id=r1 reason=window_gone'));
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'window_gone' }]);
});

test('image and ocr requests: consent narrowed, the window excluded or a pause during the last check before the send sends nothing; unchanged, it is sent', async () => {
  const sent = (s: Awaited<ReturnType<typeof running>>, mode: string) =>
    mode === 'image' ? imagePosts(s.posts).some((b) => 'jpeg_base64' in b) : textPosts(s.posts).some((b) => b.source === 'ocr');
  for (const mode of ['image', 'ocr']) {
    for (const change of ['none', 'consent', 'excluded', 'paused'] as const) {
      const s = await running({ policy: ALL_ON });
      const read = mode === 'image' ? 'capture.window' : 'ocr.recognize';
      // The second list after the read is the one the queued send checks.
      let after = 0;
      s.helper['windows.list'] = () => {
        if (s.ops().includes(read) && ++after === 2) {
          if (change === 'consent') s.state.policy = { ...ALL_ON, allowText: false, allowImages: false, allowBackgroundImages: false };
          if (change === 'excluded') s.state.blacklist = parseBlacklist({ mode: 'deny', app_names: ['TextEdit'] });
          if (change === 'paused') s.state.user = { ...NO_ANSWER, paused: true };
        }
        return list(TEXTEDIT, NOTES);
      };
      await s.request(mode);
      assert.ok(s.ops().includes(read), `${mode} ${change}`);
      assert.equal(sent(s, mode), change === 'none', `${mode} ${change}`);
    }
  }
});

/** Google Chrome in front, and a beat of it on `host`. */
const CHROME = { ...TEXTEDIT, window_id: 90, pid: 900, title: 'Docs', app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
const chromeOn = (urlHost: string) => sample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90,
  title: 'Docs', urlHost }) });
const CHROME_FRONT = { 'windows.list': list(CHROME),
  'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: 900, name: 'Google Chrome', app_id: 'com.google.Chrome', window: CHROME } }) };
const NO_BANK = parseBlacklist({ mode: 'deny', domains: ['bank.com'] });
/** `browser.front_tab`'s answer, read from Chrome's front window; null: the tab could not be read. */
const tab = (urlHost: string | null, incognito = false): FakeAnswer => (urlHost === null && !incognito ? err('automation_denied')
  : ok({ url_host: urlHost, incognito, window_id: CHROME.window_id }));

test('image request: a browser picture is captured and sent only while its front tab, asked before, after and at the send, shows the same allowed page', async () => {
  for (const [before, after, captured, body] of [
    ['docs.com', 'docs.com', true, { url_host: 'docs.com', jpeg_base64: 'SlBFRw==' }],
    ['docs.com', 'other.com', true, { url_host: null, error: 'capture_failed' }],
    ['docs.com', 'bank.com', true, { url_host: null, error: 'permission_denied' }],
    ['docs.com', null, true, { url_host: null, error: 'permission_denied' }],
    // The last beat showed docs.com, the tab now shows the excluded site.
    ['bank.com', 'docs.com', false, { url_host: null, error: 'permission_denied' }],
  ] as const) {
    const s = await running({ policy: { ...ALL_ON, allowText: false }, blacklist: NO_BANK, helper: CHROME_FRONT });
    await s.beat(chromeOn('docs.com'));
    s.requests.length = s.posts.length = 0;
    let asked = 0;
    s.helper['browser.front_tab'] = () => tab(asked++ === 0 ? before : after);
    await s.request('image', 90, 'look');
    assert.equal(s.ops().includes('capture.window'), captured, `${before} ${after}`);
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, ...body }], `${before} ${after}`);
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

test('look_window text: with window text off or level status the window list is not read, so no title; with it on it is', async () => {
  for (const [policy, listed] of [[contextPolicy({}), false], [{ ...WINDOW_TEXT, level: 'status' }, false], [WINDOW_TEXT, true]] as const) {
    const s = await running({ policy });
    await s.request('text', 77, 'look_window');
    const where = JSON.stringify(policy);
    assert.equal(s.ops().includes('windows.list'), listed, where);
    assert.equal(s.ops().includes('ax.window_text'), listed, where);
    if (!listed) assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'permission_denied' }], where);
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

test('look_window text: a consent change while the read window is checked again drops the text and its nodes, reported permission_denied', async () => {
  const s = await running({ policy: { ...WINDOW_TEXT, redact: false }, helper: { 'ax.window_text': axText('mail a@b.com') } });
  s.c.start('manual');
  let lists = 0;
  s.helper['windows.list'] = () => {
    if (lists++ === 1) {
      s.state.policy = { ...WINDOW_TEXT, redact: true };
      s.c.update(sample());
    }
    return list(TEXTEDIT, NOTES);
  };
  await s.request('text', 640, 'look_window');
  assert.ok(s.ops().includes('ax.window_text'));
  assert.deepEqual(textPosts(s.posts), []);
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }]);
});

test('a text of two pages: a pause, a stop or a blacklist saved after the first page sends no second one', async () => {
  for (const turn of ['none', 'paused', 'stop', 'blacklist'] as const) {
    let onPage = () => {};
    const s = await running({ policy: WINDOW_TEXT, helper: { 'ax.window_text': axText(`${'a'.repeat(64_000)}tail`) }, post: (path) => {
      if (path !== '/context/text') return { status: 200, body: {} };
      onPage();
      return { status: 202, body: { accepted: true } };
    } });
    s.c.start('manual');
    onPage = () => {
      if (turn === 'paused') s.state.user = { ...NO_ANSWER, paused: true };
      else if (turn === 'stop') s.c.stop();
      else if (turn === 'blacklist') s.state.blacklist = parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] });
    };
    await s.request('text', 640, 'look_window');
    assert.equal(textPosts(s.posts).length, turn === 'none' ? 2 : 1, turn);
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

test('automatic: a watch refused without Accessibility asks whether it was granted at growing waits, though no sample changes; granted, the app is watched and read', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ accessibility: 'denied' }), 'ax.watch': err('permission_denied') } });
  const watches = () => s.requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 702).length;
  const checks = () => s.ops().filter((op) => op === 'permissions.status').length;
  s.c.start('automatic');
  await s.beat();
  assert.equal(watches(), 1);
  const asked = checks();
  await s.advance(5000);
  assert.deepEqual([checks(), watches()], [asked + 1, 1], 'asked, still denied: not watched');
  await s.advance(5000);
  assert.equal(checks(), asked + 1, 'the wait doubles');
  s.helper['permissions.status'] = ok({ accessibility: 'granted' });
  s.helper['ax.watch'] = (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id });
  await s.advance(5000);
  assert.equal(watches(), 2);
  assert.equal(s.reads(), 1);
});

test('automatic: a refused watch is asked again once its wait is over, though no sample changes', async () => {
  const s = setup({ helper: { 'ax.watch': err('ax_error') } });
  const watches = () => s.requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 702).length;
  s.c.start('automatic');
  await s.beat();
  assert.equal(watches(), 1);
  s.helper['ax.watch'] = (p) => ok({ watching: p.pid !== null, pid: p.pid, watch_id: p.watch_id });
  await s.advance(4999);
  assert.equal(watches(), 1, 'not before the wait');
  await s.advance(1);
  assert.equal(watches(), 2);
  assert.equal(s.reads(), 1);
});

test('automatic: nothing without window text consent, locked, or for a blocked front window', async () => {
  for (const [o, s0] of [
    [{ policy: contextPolicy({}) }, sample()],
    [{ policy: { ...TEXT_ON, level: 'status' as const } }, sample()],
    [{}, sample({ locked: true })],
    [{}, sample({ secureInput: true })],
    [{}, sample({ frontIncognito: null })],
    // NO_RULES is deny mode whose file does not say `incognito`.
    [{}, sample({ frontIncognito: true })],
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

const TEXTEDIT_TARGET = { title: 'notes.txt', window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } };
const CHROME_TARGET = { title: 'Docs', window: { window_id: 90, pid: 900, app: 'Google Chrome', bundle_id: 'com.google.Chrome', title: 'Docs' } };
/** Our own main window, as `windows.list` and `attention.sample`'s `front` give it. */
const OWN_MAIN = { window_id: 5, pid: 4000, bounds: { x: 0, y: 0, width: 1200, height: 800 }, layer: 0, alpha: 1, title: 'Agentic Complex',
  app_name: 'Agentic Complex', app_id: 'com.example.shell' };
const OWN_FRONT = ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: 4000, name: 'Agentic Complex', app_id: 'com.example.shell', window: OWN_MAIN } });
const NO_INCOGNITO = parseBlacklist({ mode: 'deny', incognito: true });

test('look: a browser window is judged by its front tab asked now, not by the last beat of the same window id', async () => {
  const s = setup({ policy: ALL_ON, blacklist: NO_BANK, helper: CHROME_FRONT });
  for (const [host, target] of [['bank.com', { why: 'blacklisted' }], ['docs.com', CHROME_TARGET]] as const) {
    await s.beat(chromeOn('docs.com'));
    s.helper['browser.front_tab'] = tab(host);
    assert.deepEqual(await s.c.lookTarget(), target, host);
  }
});

/** Chrome in front with `window` focused, as `attention.sample` gives it. */
const chromeFocused = (window: Record<string, unknown>) => ok({ ts: 0, locked: false, secure_input: false, focus_clear: true,
  front: { pid: 900, name: 'Google Chrome', app_id: 'com.google.Chrome', window } });
/** Picture in picture: a Chrome window above the focused one, larger than a bubble. */
const CHROME_PIP = { ...CHROME, window_id: 95, title: 'Picture in picture', bounds: { x: 900, y: 500, width: 400, height: 300 } };
/** No picture, recognized text or window text was asked of the helper. */
const nothingCaptured = (ops: string[]) => !ops.some((op) => op === 'capture.window' || op === 'ocr.recognize' || op === 'ax.window_text');

test('with screen awareness off, a Chrome window in front and focused is judged by its front tab asked now: a normal tab is read, an incognito or unread one is not', async () => {
  for (const [answer, target, sent] of [[tab('docs.com'), CHROME_TARGET, 1], [tab(null, true), { why: 'incognito' }, 0],
    [tab(null), { why: 'browser_unknown' }, 0]] as const) {
    // A picture-in-picture window listed above the focused one does not stand for it.
    for (const windows of [list(CHROME), list(CHROME_PIP, CHROME)]) {
      const s = setup({ policy: ALL_ON, blacklist: NO_INCOGNITO, helper: { 'attention.sample': chromeFocused(CHROME), 'windows.list': windows, 'browser.front_tab': answer } });
      s.state.aware = false;
      s.c.start('manual');
      const where = `${JSON.stringify(answer)} ${JSON.stringify(windows)}`;
      assert.deepEqual(await s.c.lookTarget(), target, where);
      assert.deepEqual(s.requests.find(([op]) => op === 'browser.front_tab')?.[1], { app_id: 'com.google.Chrome' }, where);
      await s.request('image', 90, 'look');
      assert.equal(s.ops().includes('capture.window'), sent === 1, where);
      assert.equal(imagePosts(s.posts).filter((b) => 'jpeg_base64' in b && b.url_host === 'docs.com').length, sent, where);
    }
  }
});

test('a Chrome window in front and focused is read only by a tab answer that names it: another window\'s tab, null or no window is unknown', async () => {
  for (const [windowId, target] of [[CHROME.window_id, CHROME_TARGET], [91, { why: 'browser_unknown' }], [null, { why: 'browser_unknown' }],
    [undefined, { why: 'browser_unknown' }]] as const) {
    const answer = ok({ url_host: 'docs.com', incognito: false, ...windowId === undefined ? {} : { window_id: windowId } });
    const s = setup({ policy: ALL_ON, blacklist: NO_INCOGNITO, helper: { 'attention.sample': chromeFocused(CHROME), 'windows.list': list(CHROME), 'browser.front_tab': answer } });
    s.state.aware = false;
    s.c.start('manual');
    const where = `window_id ${windowId}`;
    assert.deepEqual(await s.c.lookTarget(), target, where);
    await s.request('image', 90, 'look');
    assert.equal(s.ops().includes('capture.window'), target === CHROME_TARGET, where);
    assert.equal(imagePosts(s.posts).filter((b) => 'jpeg_base64' in b).length, target === CHROME_TARGET ? 1 : 0, where);
  }
});

test('with our own window in front, a Chrome window behind it is unknown whatever its browser answers: nothing is captured', async () => {
  for (const answer of [tab('docs.com'), tab(null, true), tab(null)]) {
    for (const aware of [false, true]) {
      const s = setup({ policy: ALL_ON, blacklist: NO_INCOGNITO, helper: { 'attention.sample': OWN_FRONT, 'windows.list': list(OWN_MAIN, CHROME), 'browser.front_tab': answer } });
      s.state.aware = aware;
      s.c.start('manual');
      const where = `${JSON.stringify(answer)} aware=${aware}`;
      assert.deepEqual(await s.c.lookTarget(), { why: 'browser_unknown' }, where);
      await s.request('image', 90, 'look');
      await s.request('ocr', 90, 'look', 'r2');
      assert.ok(nothingCaptured(s.ops()), where);
      assert.deepEqual(textPosts(s.posts), [], where);
      assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }], where);
    }
  }
});

test('look: the list that finds the window behind ours asks for no titles; the window chosen is then read with its title', async () => {
  // As the helpers answer: title, app name and app id only with include_titles.
  const titled = (p: Record<string, unknown>) => list(...[OWN_MAIN, TEXTEDIT].map((w) => (p.include_titles === true ? w
    : { window_id: w.window_id, pid: w.pid, bounds: w.bounds, layer: w.layer, alpha: w.alpha })));
  const s = setup({ policy: ALL_ON, helper: { 'attention.sample': OWN_FRONT, 'windows.list': titled } });
  s.c.start('manual');
  assert.deepEqual(await s.c.lookTarget(), TEXTEDIT_TARGET);
  const lists = s.requests.filter(([op]) => op === 'windows.list').map(([, p]) => p);
  assert.deepEqual(lists[0], { layer0_only: true, include_titles: false });
  assert.ok(lists.slice(1).every((p) => p.include_titles === true && p.layer0_only === undefined));
});

test('Chrome in front with another of its windows focused: the window asked about is unknown wherever it is listed', async () => {
  const other = { ...CHROME, window_id: 91, title: 'Private' };
  // Last: the front app is not told as the window's browser.
  for (const [front, windows] of [[chromeFocused(other), list(other, CHROME)], [chromeFocused(other), list(CHROME, other)],
    [ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: 900, name: 'Google Chrome', app_id: null, window: CHROME } }), list(CHROME)]] as const) {
    const s = setup({ policy: ALL_ON, helper: { 'attention.sample': front, 'windows.list': windows, 'browser.front_tab': tab('docs.com') } });
    s.state.aware = false;
    s.c.start('manual');
    await s.request('image', 90, 'look');
    await s.request('ocr', 90, 'look', 'r2');
    const where = JSON.stringify([front, windows]);
    assert.ok(nothingCaptured(s.ops()), where);
    assert.deepEqual(textPosts(s.posts), [], where);
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }], where);
  }
});

test('a focus change while the browser is asked: its answer stands for neither window', async () => {
  const other = { ...CHROME, window_id: 91, title: 'Private' };
  // The answer may be of either window: the user switched away from window 90, or to it, before the ask returned.
  for (const [before, after] of [[chromeFocused(CHROME), chromeFocused(other)], [chromeFocused(CHROME), OWN_FRONT],
    [chromeFocused(other), chromeFocused(CHROME)], [OWN_FRONT, chromeFocused(CHROME)]] as const) {
    const s = setup({ policy: ALL_ON, helper: { 'attention.sample': before, 'windows.list': list(CHROME, other) } });
    s.state.aware = false;
    s.c.start('manual');
    s.helper['browser.front_tab'] = () => {
      s.helper['attention.sample'] = after;
      return tab('docs.com');
    };
    const where = JSON.stringify([before, after]);
    assert.deepEqual(await s.c.lookTarget(), { why: 'browser_unknown' }, where);
    s.helper['attention.sample'] = before;
    await s.request('image', 90, 'look');
    assert.ok(nothingCaptured(s.ops()), where);
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'permission_denied' }], where);
  }
});

test('look: with 屏幕识读 off no window is read or named; turned off or stopped during the lookup it names none', async () => {
  const off = setup({ policy: ALL_ON });
  off.state.reading = false;
  assert.deepEqual(await off.c.lookTarget(), { why: 'paused' });
  assert.deepEqual(off.ops(), []);
  for (const turn of ['reading', 'stop'] as const) {
    const s = setup({ policy: ALL_ON });
    s.c.start('manual');
    s.helper['permissions.status'] = () => {
      if (turn === 'reading') s.state.reading = false;
      else s.c.stop();
      return ok({ accessibility: 'granted' });
    };
    assert.deepEqual(await s.c.lookTarget(), { why: 'paused' }, turn);
  }
  assert.deepEqual(await setup({ policy: ALL_ON }).c.lookTarget(), TEXTEDIT_TARGET);
});

test('look: the blacklist is read once the Accessibility check returned, and a window id that moved to another process names none', async () => {
  const s = setup({ policy: ALL_ON });
  s.helper['permissions.status'] = () => {
    s.state.blacklist = parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] });
    return ok({ accessibility: 'granted' });
  };
  assert.deepEqual(await s.c.lookTarget(), { why: 'blacklisted' });
  let lists = 0;
  const t = setup({ policy: ALL_ON, helper: { 'windows.list': () => (lists++ === 0 ? list(TEXTEDIT, NOTES) : list({ ...TEXTEDIT, pid: 703 }, NOTES)) } });
  assert.deepEqual(await t.c.lookTarget(), { why: 'no_focus' });
});

test('look and an image request: a locked or asleep screen reads nothing, a lock during the capture sends nothing', async () => {
  const locked = setup({ policy: ALL_ON, helper: { 'attention.sample': ok({ ts: 0, locked: true, secure_input: false, front: TEXTEDIT_FRONT }) } });
  assert.deepEqual(await locked.c.lookTarget(), { why: 'paused' });
  assert.ok(!locked.ops().includes('windows.list'));
  for (const over of [{ locked: true }, { asleep: true }]) {
    const s = await running({ policy: ALL_ON });
    await s.beat(sample(over));
    s.requests.length = s.posts.length = 0;
    assert.deepEqual(await s.c.lookTarget(), { why: 'paused' }, JSON.stringify(over));
    await s.request('image', 640, 'look');
    assert.ok(!s.ops().includes('capture.window'), JSON.stringify(over));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'permission_denied' }], JSON.stringify(over));
  }
  const s = await running({ policy: ALL_ON });
  const shot = s.helper['capture.window'] as FakeAnswer;
  s.helper['capture.window'] = () => {
    s.helper['attention.sample'] = ok({ ts: 0, locked: true, secure_input: false, front: TEXTEDIT_FRONT });
    return shot;
  };
  await s.request('image', 640, 'look');
  assert.ok(s.ops().includes('capture.window'));
  assert.ok(!imagePosts(s.posts).some((b) => 'jpeg_base64' in b));
});

test('a helper that rules out secure input only when asked with guard_focus (Windows without UI Automation) lets no look, picture, text or selection out', async () => {
  const entries: [string, (s: Awaited<ReturnType<typeof running>>) => Promise<boolean>][] = [
    ['image', async (s) => { await s.request('image'); return imagePosts(s.posts).some((b) => 'jpeg_base64' in b); }],
    ['text', async (s) => { await s.request('text'); await s.beat(); await s.beat(); return textPosts(s.posts).some((b) => 'text' in b); }],
    ['look', async (s) => 'window' in await s.c.lookTarget()],
    ['selection', async (s) => (await s.c.readSelection()).decision.kind === 'read'],
  ];
  for (const guarded of [true, false]) {
    for (const [entry, leaves] of entries) {
      const s = await running({ policy: ALL_ON, helper: { 'ax.selected_text': ok({ text: 'balance' }) } });
      // Unguarded, the helper answers false for a focus it could not check; guarded, true.
      s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, secure_input: guarded && p.guard_focus === true, focus_clear: !guarded, front: TEXTEDIT_FRONT });
      assert.equal(await leaves(s), !guarded, `${entry} ${guarded}`);
    }
  }
});

test('with Accessibility granted, a focus the helper does not vouch for as no password field lets no look, picture, text or selection out; one it vouches for does', async () => {
  const entries: [string, (s: Awaited<ReturnType<typeof running>>) => Promise<boolean>][] = [
    ['image', async (s) => { await s.request('image'); return imagePosts(s.posts).some((b) => 'jpeg_base64' in b); }],
    ['text', async (s) => { await s.request('text'); await s.beat(); await s.beat(); return textPosts(s.posts).some((b) => 'text' in b); }],
    ['look', async (s) => 'window' in await s.c.lookTarget()],
    ['selection', async (s) => (await s.c.readSelection()).decision.kind === 'read'],
  ];
  for (const clear of [false, true]) {
    for (const [entry, leaves] of entries) {
      const s = await running({ policy: ALL_ON, helper: { 'ax.selected_text': ok({ text: 'balance' }) } });
      // secure_input is the system's secure input only; focus_clear also rules out a field the helper's rules call sensitive.
      s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, secure_input: false, focus_role: 'AXTextField', ...p.guard_focus === true && { focus_clear: clear },
        front: TEXTEDIT_FRONT });
      assert.equal(await leaves(s), clear, `${entry} ${clear}`);
    }
  }
  // Without Accessibility the macOS helper vouches for no focus, and a picture is all that can be read.
  const s = await running({ policy: ALL_ON, helper: { 'permissions.status': ok({ accessibility: 'denied' }) } });
  s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, secure_input: false, ...p.guard_focus === true && { focus_clear: false },
    front: TEXTEDIT_FRONT });
  await s.request('image');
  assert.ok(imagePosts(s.posts).some((b) => 'jpeg_base64' in b));
});

test('an incognito window is refused whatever blacklist.json says of incognito: a look and a picture; a normal tab of the same browser is read', async () => {
  for (const incognito of [true, false]) {
    // NO_RULES is deny mode whose file does not say `incognito`.
    const look = setup({ policy: ALL_ON, helper: { ...CHROME_FRONT, 'browser.front_tab': tab('docs.com', incognito) } });
    assert.deepEqual(await look.c.lookTarget(), incognito ? { why: 'incognito' } : CHROME_TARGET, `look ${incognito}`);
    const image = await running({ policy: ALL_ON, helper: { ...CHROME_FRONT, 'browser.front_tab': tab('docs.com', incognito) } });
    await image.request('image', 90);
    assert.equal(imagePosts(image.posts).some((b) => 'jpeg_base64' in b), !incognito, `image ${incognito}`);
    assert.equal(image.ops().includes('capture.window'), !incognito, `image ${incognito}`);
  }
});

test('a browser window listed without its app id is judged by the front app that has it focused: incognito or unknown is refused, a normal tab read', async () => {
  const front = (appId: string, name: string) => ok({ ts: 0, locked: false, secure_input: false, focus_clear: true,
    front: { pid: 900, name, app_id: appId, window: CHROME } });
  for (const [appId, name, answer, sent] of [
    ['com.google.Chrome', 'Google Chrome', tab('docs.com', true), false],
    ['com.google.Chrome', 'Google Chrome', tab(null), false],
    ['org.mozilla.firefox', 'Firefox', tab('docs.com'), false],
    ['com.google.Chrome', 'Google Chrome', tab('docs.com'), true],
    ['com.apple.TextEdit', 'TextEdit', tab('docs.com', true), true],
  ] as const) {
    const s = await running({ policy: ALL_ON, helper: { 'windows.list': list({ ...CHROME, app_id: null }), 'attention.sample': front(appId, name),
      'browser.front_tab': answer } });
    await s.request('image', 90);
    assert.equal(imagePosts(s.posts).some((b) => 'jpeg_base64' in b), sent, `${appId} ${JSON.stringify(answer)}`);
  }
});

test('a beat in secure input refuses what a later probe would let out', async () => {
  for (const [secureInput, target] of [[true, { why: 'secure_input' }], [false, TEXTEDIT_TARGET]] as const) {
    const s = setup({ policy: ALL_ON });
    await s.beat(sample({ secureInput }));
    assert.deepEqual(await s.c.lookTarget(), target);
  }
});

test('text, a recognized picture and a selection of a browser are judged by a tab or a beat of now, not by the last beat of the same window id', async () => {
  const helper = { ...CHROME_FRONT, 'ax.selected_text': ok({ text: 'balance' }) };
  for (const [host, sent] of [['docs.com', 1], ['bank.com', 0]] as const) {
    for (const [mode, reason] of [['text', 'look_window'], ['ocr', 'look']] as const) {
      const s = await running({ policy: ALL_ON, blacklist: NO_BANK, helper });
      s.c.start('manual');
      await s.beat(chromeOn('docs.com'));
      let asked = 0;
      s.helper['browser.front_tab'] = () => tab(asked++ === 0 ? 'docs.com' : host);
      await s.request(mode, 90, reason);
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
    [{ helper: { 'attention.sample': ok({ secure_input: false, focus_clear: true, front: null }) } }, sample({ front: null }), '未检测到有效前台窗口，未读取内容'],
  ];
  for (const [o, s0, message] of cases) {
    const s = setup(o);
    await s.beat(s0);
    assert.deepEqual((await s.c.readSelection()).decision, { kind: 'refused', message });
    assert.ok(!s.ops().includes('ax.selected_text') && !s.ops().includes('clipboard.read'));
  }
});

/** A Store-packaged Notepad window, and `apps.running`'s answer for its process with the program file at `path`. */
const NOTEPAD = { ...TEXTEDIT, title: 'a.txt', app_name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' };
const NOTEPAD_EXE = 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2410.21.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe';
const appsRunning = (path: string) => ok({ apps: [{ pid: NOTEPAD.pid, name: NOTEPAD.app_name, app_id: NOTEPAD.app_id, path, launched_at: 1, regular: true }] });

test('selection: a window of an app that is no browser, packaged or not, is read; a browser of unknown or incognito state is refused', async () => {
  const FIREFOX = { ...TEXTEDIT, title: 'Docs', app_name: 'Firefox', app_id: 'Mozilla.Firefox_n80bbvh6b1yt2!App' };
  const unknown = '无法确认该浏览器窗口是否为无痕模式，未读取内容';
  for (const [w, incognito, decision] of [
    [NOTEPAD, null, { kind: 'read', read: { source: 'selection', text: 'hello', truncated: false } }],
    [TEXTEDIT, false, { kind: 'read', read: { source: 'selection', text: 'hello', truncated: false } }],
    [FIREFOX, null, { kind: 'refused', message: unknown }],
    [CHROME, null, { kind: 'refused', message: unknown }],
    [CHROME, true, { kind: 'refused', message: '当前为无痕浏览器窗口，未读取内容' }],
  ] as const) {
    const s = setup({ helper: { 'windows.list': list(w), 'ax.selected_text': ok({ text: 'hello' }), 'apps.running': appsRunning(NOTEPAD_EXE),
      'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: w.pid, name: w.app_name, app_id: w.app_id, window: w } }) } });
    const beat = sample({ front: win({ app: w.app_name, bundleId: w.app_id, pid: w.pid, windowId: w.window_id, title: w.title }), frontIncognito: incognito });
    const read = s.c.readSelection();
    for (let i = 0; i < 3; i++) await s.beat(beat);
    assert.deepEqual((await read).decision, decision, w.app_id);
  }
});

test('selection: a packaged app excluded by its program file name is refused as computer use refuses it; one of unknown program file is not read', async () => {
  const read = { kind: 'read', read: { source: 'selection', text: 'hello', truncated: false } };
  const excluded = { kind: 'refused', message: '当前窗口位于排除名单内，未读取内容' };
  const unknown = { kind: 'refused', message: '无法确认该浏览器窗口是否为无痕模式，未读取内容' };
  for (const [mode, bundles, apps, decision] of [
    ['deny', ['notepad.exe'], appsRunning(NOTEPAD_EXE), excluded],
    ['allow', ['notepad.exe'], appsRunning(NOTEPAD_EXE), excluded],
    ['deny', ['wordpad.exe'], appsRunning(NOTEPAD_EXE), read],
    ['deny', [], appsRunning(NOTEPAD_EXE), read],
    ['deny', ['notepad.exe'], err('unsupported'), unknown],
    ['deny', [], ok({ apps: [] }), unknown],
    ['deny', [], appsRunning('C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad'), unknown],
  ] as const) {
    // Allow mode reads the window by its app name, which the allow list holds.
    const blacklist = parseBlacklist({ mode, bundle_ids: bundles, allow: { app_names: [NOTEPAD.app_name] } });
    const s = setup({ blacklist, helper: { 'windows.list': list(NOTEPAD), 'ax.selected_text': ok({ text: 'hello' }), 'apps.running': apps,
      'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: NOTEPAD.pid, name: NOTEPAD.app_name, app_id: NOTEPAD.app_id, window: NOTEPAD } }) } });
    const beat = sample({ front: win({ app: NOTEPAD.app_name, bundleId: NOTEPAD.app_id, pid: NOTEPAD.pid, windowId: NOTEPAD.window_id, title: NOTEPAD.title }), frontIncognito: null });
    const answer = s.c.readSelection();
    for (let i = 0; i < 3; i++) await s.beat(beat);
    const at = `${mode} ${JSON.stringify(bundles)} ${JSON.stringify(apps)}`;
    assert.deepEqual((await answer).decision, decision, at);
    assert.equal(s.ops().includes('ax.selected_text'), decision === read, at);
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

test('VERIFY narrow: a focus read as a password field is refused on every path; no focused element at all is read', async () => {
  const entries: [string, (s: Awaited<ReturnType<typeof running>>) => Promise<boolean>][] = [
    ['image', async (s) => { await s.request('image'); return imagePosts(s.posts).some((b) => 'jpeg_base64' in b); }],
    ['text', async (s) => { await s.request('text'); await s.beat(); await s.beat(); return textPosts(s.posts).some((b) => 'text' in b); }],
    ['look', async (s) => 'window' in await s.c.lookTarget()],
    ['selection', async (s) => (await s.c.readSelection()).decision.kind === 'read'],
  ];
  for (const [clear, role, leaves] of [[false, 'AXTextField', false], [false, null, true], [true, 'AXTextArea', true]] as const) {
    for (const [entry, run] of entries) {
      const s = await running({ policy: ALL_ON, helper: { 'ax.selected_text': ok({ text: 'balance' }) } });
      s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, secure_input: false, focus_role: p.signals_only === true ? null : role,
        ...p.guard_focus === true && { focus_clear: clear }, front: TEXTEDIT_FRONT });
      assert.equal(await run(s), leaves, `${entry} clear=${clear} role=${role}`);
    }
  }
});
