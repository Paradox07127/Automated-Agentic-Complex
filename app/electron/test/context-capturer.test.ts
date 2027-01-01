// The screen context loop (src/main/context/): its request handling, automatic reads, failure
// reports and selection reads, on a fake platform helper, a fake agentd, fake attention beats and a fake clock. Nothing here reads the real
// system's windows, screen or clipboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionSample, type AttentionWindow, type BlacklistRules, HIDE_ALL, parseBlacklist } from '../src/common/attention.ts';
import { attentionSample, err, type FakeAnswer, ok, SECURE_READINGS, secureAnswers } from './fake-helper.ts';
import { type AgentdReply, type ContextPolicy, contextPolicy } from '../src/common/screen-context.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { NO_ANSWER, type UserAnswer } from '../src/main/attention/sampler.ts';
import { ContextCapturer, type ContextPorts } from '../src/main/context/capturer.ts';
import { settle } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({});

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);

const win = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});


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
  matched: true, text, text_rects: [{ x: 1, y: 2, width: 300, height: 20 }], ...over,
});

const TEXT_ON: ContextPolicy = { ...contextPolicy({}), allowText: true };
const ALL_ON: ContextPolicy = { allowText: true, allowImages: true, allowBackgroundImages: true };

function setup(o: { helper?: Record<string, Answer>; policy?: ContextPolicy; blacklist?: BlacklistRules;
  post?: (path: string, body: Record<string, unknown>) => AgentdReply | Promise<AgentdReply> } = {}) {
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
    'ax.watch': (p) => ok({ watching: p.pid !== null, pid: p.pid }),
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
    beat: async (s: AttentionSample = attentionSample()) => { c.update(s); await settle(30); },
    /** The helper's `ax.notification` on the shared watch. */
    notify: (data: Record<string, unknown>) => axWatch.event('ax.notification', { ...data }),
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

test('automatic: the front window changed, excluded, locked or asleep at the beat after the read drops the text', async () => {
  const other = win({ windowId: 641, title: 'other.txt' });
  for (const [over, sent] of [[{}, 1], [{ front: win() }, 0], [{ front: { ...other, title: 'Private notes' } }, 0],
    [{ locked: true }, 0], [{ asleep: true }, 0]] as const) {
    const s = await running({ blacklist: parseBlacklist({ titles: ['Private'] }) });
    await s.beat(attentionSample({ front: other }));
    assert.equal(textPosts(s.posts).length, 0, 'waits for the beat after the read');
    await s.beat(attentionSample({ front: other, ...over }));
    assert.equal(textPosts(s.posts).filter((b) => b.window_id === 641).length, sent, JSON.stringify(over));
  }
});

test('secure input or a focused password field lets no picture, text, look or selection out; only a focus known to be neither does', async () => {
  const entries: [string, (s: Awaited<ReturnType<typeof running>>) => Promise<boolean>][] = [
    ['image', async (s) => { await s.request('image'); return imagePosts(s.posts).some((b) => 'jpeg_base64' in b); }],
    ['text', async (s) => { await s.request('text', 640, 'look_window'); return textPosts(s.posts).some((b) => 'text' in b); }],
    ['look', async (s) => 'window' in await s.c.lookTarget()],
    ['selection', async (s) => (await s.c.readSelection()).decision.kind === 'read'],
  ];
  const field = { secure_input: false, focus_role: 'AXTextField' };
  // Each makes a helper that answers one check after another; `guarded`: the request had guard_focus.
  const readings: [() => (guarded: boolean) => Record<string, unknown>, boolean][] = [
    ...SECURE_READINGS.map(({ answers, known }): (typeof readings)[number] => [() => {
      const next = secureAnswers(answers);
      return () => ({ secure_input: next() });
    }, known]),
    // Windows without UI Automation answers only the guarded question.
    [() => (guarded) => ({ secure_input: guarded }), false],
    [() => (guarded) => ({ ...field, ...guarded && { focus_clear: false } }), false],
    [() => (guarded) => ({ ...field, ...guarded && { focus_clear: true } }), true],
    // The macOS helper could not read what has the focus; that nothing has it, it says as clear.
    [() => (guarded) => ({ secure_input: false, ...guarded && { focus_clear: null } }), false],
  ];
  for (const [i, [helper, known]] of readings.entries()) {
    for (const [entry, leaves] of entries) {
      const s = await running({ policy: ALL_ON, helper: { 'ax.selected_text': ok({ text: 'balance' }) } });
      const read = helper();
      s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, focus_role: null, front: TEXTEDIT_FRONT, ...p.guard_focus === true && { focus_clear: true },
        ...read(p.guard_focus === true) });
      assert.equal(await leaves(s), known, `${entry} reading ${i}`);
    }
  }
  // Without Accessibility the macOS helper vouches for no focus; only a known refusal of it lets the picture out.
  const unvouched = ok({ ts: 0, locked: false, ...field, focus_clear: false, front: TEXTEDIT_FRONT });
  for (const [entry, leaves] of entries) {
    assert.equal(await leaves(await running({ policy: ALL_ON, helper: { 'attention.sample': unvouched, 'permissions.status': err('timeout'),
      'ax.selected_text': ok({ text: 'balance' }) } })), false, `${entry} with the permission unread`);
  }
  assert.equal(await entries[0]![1](await running({ policy: ALL_ON, helper: { 'attention.sample': unvouched, 'permissions.status': ok({ accessibility: 'denied' }) } })), true);
});

test('text request: consent revoked during the read drops the text; the settings save owns the revocation', async () => {
  const s = await running();
  s.helper['ax.window_text'] = async () => {
    s.state.policy = contextPolicy({});
    return axText('hello');
  };
  await s.request('text', 640, 'look_window');
  s.c.update(attentionSample());
  await settle(30);
  assert.equal(textPosts(s.posts).length, 0);
  await s.request('text', 640, 'look_window', 'r2');
  assert.ok(s.logs.includes('CAPTURE request_blocked id=r2 reason=blocked'));
  assert.ok(!s.posts.some(([p]) => p === '/settings/changed'));
});

// ---- image requests

test('image and ocr requests: a background browser window reads as unknown, whatever it showed while in front or its browser answers', async () => {
  const chrome = { window_id: 90, pid: 900, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, alpha: 1, title: 'Docs',
    app_name: 'Google Chrome', app_id: 'com.google.Chrome' };
  for (const mode of ['image', 'ocr']) {
    // Chrome is the first browser window listed, behind TextEdit, and its browser answers a normal tab.
    const s = await running({ policy: ALL_ON, helper: { 'windows.list': list(chrome, TEXTEDIT), 'browser.front_tab': ok({ url_host: 'allowed.com', incognito: false, window_id: chrome.window_id }) } });
    await s.beat(attentionSample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90, title: 'Docs',
      urlHost: 'allowed.com' }) }));
    await s.beat();
    await s.beat();
    s.requests.length = s.posts.length = 0;
    await s.request(mode, 90);
    assert.ok(!s.ops().includes('capture.window') && !s.ops().includes('ocr.recognize'), mode);
    assert.deepEqual(textPosts(s.posts), [], mode);
    if (mode === 'image') assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'blocked' }]);
  }
});

test('while observation is paused the window the user asks about is read by its picture and its text; a background request reads nothing', async () => {
  const PAUSED = { ...NO_ANSWER, paused: true };
  const browser = await running({ policy: ALL_ON, helper: { ...CHROME_FRONT, 'browser.front_tab': tab('docs.com') } });
  browser.state.user = PAUSED;
  assert.deepEqual(await browser.c.lookTarget(), CHROME_TARGET);
  await browser.request('image', 90, 'look_window');
  assert.ok(imagePosts(browser.posts).some((b) => 'jpeg_base64' in b));
  const text = await running({ policy: ALL_ON });
  text.state.user = PAUSED;
  await text.request('text', 640, 'look_window');
  assert.equal(textPosts(text.posts).length, 1);
  for (const mode of ['image', 'text']) {
    const s = await running({ policy: ALL_ON });
    s.state.user = PAUSED;
    await s.request(mode, 640, 'judge');
    assert.deepEqual([s.ops().includes('capture.window'), s.ops().includes('ax.window_text')], [false, false], mode);
  }
});

test('image and ocr requests: consent narrowed, the window excluded, gone or in secure input, or a pause during the last check before the send sends nothing; unchanged, it is sent', async () => {
  const sent = (s: Awaited<ReturnType<typeof running>>, mode: string) =>
    mode === 'image' ? imagePosts(s.posts).some((b) => 'jpeg_base64' in b) : textPosts(s.posts).some((b) => b.source === 'ocr');
  for (const mode of ['image', 'ocr']) {
    for (const change of ['none', 'consent', 'excluded', 'paused', 'resumed', 'reopened', 'gone', 'secure'] as const) {
      const s = await running({ policy: ALL_ON });
      const read = mode === 'image' ? 'capture.window' : 'ocr.recognize';
      let after = 0;
      s.helper['windows.list'] = () => {
        if (s.ops().includes(read) && ++after === 1) {
          if (change === 'consent') s.state.policy = { ...ALL_ON, allowText: false, allowImages: false, allowBackgroundImages: false };
          if (change === 'excluded') s.state.blacklist = parseBlacklist({ app_names: ['TextEdit'] });
          if (change === 'paused') s.state.user = { ...NO_ANSWER, paused: true };
          if (change === 'resumed') { s.c.intake(false); s.c.intake(true); }
          if (change === 'reopened') {
            s.state.policy = contextPolicy({});
            s.c.settingsChanged();
            s.state.policy = ALL_ON;
            s.c.settingsChanged();
          }
          if (change === 'secure') s.helper['attention.sample'] = ok({ ts: 0, locked: false, secure_input: true, front: TEXTEDIT_FRONT });
          if (change === 'gone') return list(NOTES);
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
const chromeOn = (urlHost: string) => attentionSample({ front: win({ app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 900, windowId: 90,
  title: 'Docs', urlHost }) });
const CHROME_FRONT = { 'windows.list': list(CHROME),
  'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: 900, name: 'Google Chrome', app_id: 'com.google.Chrome', window: CHROME } }) };
const NO_BANK = parseBlacklist({ domains: ['bank.com'] });
/** `browser.front_tab`'s answer, read from Chrome's front window; null: the tab could not be read. */
const tab = (urlHost: string | null, incognito = false): FakeAnswer => (urlHost === null && !incognito ? err('automation_denied')
  : ok({ url_host: urlHost, incognito, window_id: CHROME.window_id }));

test('image request: a browser picture is captured and sent only while its front tab, asked before the capture and at the send, shows the same allowed page', async () => {
  for (const [before, after, captured, body] of [
    ['docs.com', 'docs.com', true, { url_host: 'docs.com', jpeg_base64: 'SlBFRw==' }],
    ['docs.com', 'other.com', true, { url_host: null, error: 'capture_failed' }],
    ['docs.com', 'bank.com', true, { url_host: null, error: 'blocked' }],
    ['docs.com', null, true, { url_host: null, error: 'blocked' }],
    // The last beat showed docs.com, the tab now shows the excluded site.
    ['bank.com', 'docs.com', false, { url_host: null, error: 'blocked' }],
  ] as const) {
    const s = await running({ policy: { ...ALL_ON, allowText: false }, blacklist: NO_BANK, helper: CHROME_FRONT });
    await s.beat(chromeOn('docs.com'));
    s.requests.length = s.posts.length = 0;
    let asked = 0;
    s.helper['browser.front_tab'] = () => tab(asked++ === 0 ? before : after);
    await s.request('image', 90, 'look');
    assert.deepEqual(s.requests.filter(([op]) => op === 'capture.window').map(([, p]) => p.max_long_side), captured ? [1280] : [], `${before} ${after}`);
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, ...body }], `${before} ${after}`);
    assert.equal(asked, captured ? 2 : 1);
  }
});

// ---- OCR requests

test('ocr request: the helper recognizes the window and the text is posted, source ocr', async () => {
  const s = await running({ policy: ALL_ON, helper: { 'ocr.recognize': ok({ text: 'mail a@b.com', languages: ['en-US'],
    lines: [{ text: 'mail a@b.com', bounds: { x: 0, y: 0, width: 1, height: 0.5 } }] }) } });
  await s.request('ocr');
  const [body] = textPosts(s.posts);
  assert.equal(body?.text, 'mail a@b.com');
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
  for (const [reason, allowed] of [['look', 'allowImages'], ['look_window', 'allowImages'], ['judge', 'allowBackgroundImages']] as const) {
    const on = await running({ policy: { ...ALL_ON, allowImages: false, allowBackgroundImages: false, [allowed]: true } });
    await on.request('image', 640, reason);
    assert.ok(on.ops().includes('capture.window'), reason);
    const other = await running({ policy: { ...ALL_ON, [allowed]: false } });
    await other.request('image', 640, reason);
    assert.ok(!other.ops().includes('capture.window'), reason);
  }
});

test('image request: background screenshots alone take the picture and read no text', async () => {
  const s = await running({ policy: contextPolicy({ share_background_screenshots: true }) });
  await s.request('image', 640, 'judge');
  assert.ok(s.ops().includes('capture.window'));
  assert.deepEqual(textPosts(s.posts), []);
});

// ---- look_window text requests

test('look_window text: with screen text off the window list is not read, so no title; with it on it is', async () => {
  for (const [policy, listed] of [[contextPolicy({}), false], [TEXT_ON, true]] as const) {
    const s = await running({ policy });
    await s.request('text', 77, 'look_window');
    const where = JSON.stringify(policy);
    assert.equal(s.ops().includes('windows.list'), listed, where);
    assert.equal(s.ops().includes('ax.window_text'), listed, where);
    if (!listed) assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'blocked' }], where);
  }
});

test('look_window text: while the last beat is locked or asleep nothing is read and it reports blocked', async () => {
  for (const over of [{ locked: true }, { asleep: true }]) {
    const s = await running({ policy: TEXT_ON });
    await s.beat(attentionSample(over));
    s.requests.length = s.posts.length = s.logs.length = 0;
    await s.request('text', 77, 'look_window');
    assert.ok(!s.ops().includes('ax.window_text'), JSON.stringify(over));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 77, url_host: null, error: 'blocked' }]);
  }
});

test('a whole-window text goes in one post with the share of the window its text covers', async () => {
  const text = 'a'.repeat(200_000);
  // The left half of the 800 x 600 window at 0, 25; a rect outside it counts for nothing.
  const s = await running({ policy: TEXT_ON, helper: { 'ax.window_text': axText(text, {
    text_rects: [{ x: 0, y: 25, width: 400, height: 600 }, { x: 900, y: 25, width: 100, height: 100 }] }) } });
  await s.request('text', 640, 'look_window');
  const [body, ...more] = textPosts(s.posts);
  assert.deepEqual([body?.text === text, more.length, body?.window_area], [true, 0, 480_000]);
  assert.ok(Math.abs((body?.text_area_ratio as number) - 0.5) < 0.02);
});

// ---- automatic reads

test('automatic: while agentd\'s answer says paused the watch stops and nothing is read; reads again once it is not', async () => {
  const s = await running();
  s.state.user = { ...NO_ANSWER, paused: true };
  await s.beat();
  assert.deepEqual(s.requests.at(-1), ['ax.watch', { pid: null, notifications: [] }]);
  s.notify({ pid: 702, notification: 'value' });
  await s.advance(5000);
  await s.beat(attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  await s.advance(5000);
  assert.equal(s.reads(), 0);
  s.state.user = NO_ANSWER;
  await s.beat(attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1, 'resumed');
});

test('requests: a pause during the window lookup or a read drops the request before its next read; it is reported blocked', async () => {
  const PAUSED = { ...NO_ANSWER, paused: true };
  for (const [mode, reason, read] of [['image', 'judge', 'capture.window'], ['ocr', 'judge', 'ocr.recognize']]) {
    const s = await running({ policy: ALL_ON });
    s.helper['windows.list'] = () => { s.state.user = PAUSED; return list(TEXTEDIT, NOTES); };
    await s.request(mode!, 640, reason, 'r1');
    assert.ok(!s.ops().includes(read!), `${mode} ${reason}: ${s.ops()}`);
    assert.deepEqual(s.posts.map(([path, b]) => [path, b.request_id, b.error]), [['/context/image', 'r1', 'blocked']], `${mode} ${reason}`);
    assert.ok(s.logs.includes('CAPTURE request_dropped id=r1 reason=paused'), `${mode} ${reason}: ${s.logs}`);
  }
  for (const [mode, reason, read] of [['image', 'judge', 'capture.window'], ['ocr', 'judge', 'ocr.recognize']]) {
    const s = await running({ policy: ALL_ON });
    const answer = s.helper[read!] as FakeAnswer;
    s.helper[read!] = () => { s.state.user = PAUSED; return answer; };
    await s.request(mode!, 640, reason, 'r2');
    await s.beat();
    await s.beat();
    const ops = s.ops(), reads = ['windows.list', 'capture.window', 'ocr.recognize', 'ax.window_text'];
    assert.deepEqual(ops.slice(ops.indexOf(read!) + 1).filter((op) => reads.includes(op)), [], `${mode} ${reason}: ${ops}`);
    assert.deepEqual(s.posts.map(([path, b]) => [path, b.request_id, b.error]), [['/context/image', 'r2', 'blocked']], `${mode} ${reason}`);
    assert.ok(s.logs.includes('CAPTURE request_dropped id=r2 reason=paused'), `${mode} ${reason}: ${s.logs}`);
  }
});

test('paused: the window the user asks about is read by its text or its picture, for a browser too; an excluded or private one is not', async () => {
  const chrome = (incognito: boolean) => ({ 'windows.list': list(CHROME, TEXTEDIT), 'attention.sample': chromeFocused(CHROME),
    'browser.front_tab': ok({ url_host: 'allowed.com', incognito, window_id: CHROME.window_id }) });
  for (const [mode, windowId, helper, blacklist, sent] of [['text', 640, {}, NO_RULES, 'text'], ['image', 90, chrome(false), NO_RULES, 'jpeg_base64'],
    ['image', 90, chrome(true), NO_RULES, null], ['text', 640, {}, parseBlacklist({ app_names: ['TextEdit'] }), null],
    ['image', 640, {}, parseBlacklist({ app_names: ['TextEdit'] }), null]] as const) {
    const s = await running({ policy: ALL_ON, helper, blacklist });
    s.state.user = { ...NO_ANSWER, paused: true };
    await s.request(mode, windowId, 'look_window');
    assert.deepEqual(s.posts.map(([, b]) => 'text' in b ? 'text' : 'jpeg_base64' in b ? 'jpeg_base64' : b.error),
      [sent ?? 'blocked'], `${mode} ${windowId} ${sent}`);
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
  await s.beat(attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(s.reads(), 1);
  s.state.user = { ...NO_ANSWER, paused: true };
  release(axText('secret'));
  await settle(30);
  await s.beat(attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  await s.beat(attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) }));
  assert.equal(textPosts(s.posts).length, 0, 'in flight');
});

test('a picture she is asked for during an automatic read is captured and sent, and two requests at once are both answered; the read\'s text still goes out', async () => {
  const s = await running({ policy: ALL_ON });
  let release: (a: FakeAnswer) => void = () => {};
  s.helper['ax.window_text'] = () => new Promise((resolve) => { release = resolve; });
  const other = attentionSample({ front: win({ windowId: 77, pid: 800, app: 'Notes', bundleId: 'com.apple.Notes', title: 'Groceries' }) });
  await s.beat(other);
  await s.beat(other);
  assert.equal(s.reads(), 1);
  void s.request('image', 640, 'look', 'r1');
  await s.request('image', 77, 'look', 'r2');
  assert.deepEqual(imagePosts(s.posts).map((b) => [b.request_id, 'jpeg_base64' in b]), [['r1', true], ['r2', true]]);
  release(axText('automatic'));
  await settle(30);
  await s.beat(other);
  assert.deepEqual(textPosts(s.posts).map((b) => b.text), ['automatic']);
});

test('requests: one that waited while the settings changed is judged by the new ones, and answered either way', async () => {
  for (const [allowImages, sent] of [[true, 'jpeg_base64'], [false, 'error']] as const) {
    const s = await running({ policy: ALL_ON });
    const shot = s.helper['capture.window'] as FakeAnswer;
    let release: (a: FakeAnswer) => void = () => {};
    s.helper['capture.window'] = () => new Promise((resolve) => { release = resolve; });
    await s.request('image', 640, 'look', 'r1');
    await s.request('image', 640, 'look', 'r2');
    s.state.policy = { ...ALL_ON, allowText: false, allowImages };
    s.c.update(attentionSample());
    s.helper['capture.window'] = shot;
    release(shot);
    await settle(30);
    assert.deepEqual(imagePosts(s.posts).filter((b) => b.request_id === 'r2').map((b) => sent in b), [true]);
  }
});

test('a look she was asked for reports to agentd when the helper goes, the screen locks or a switch changes during it, also while queued', async () => {
  for (const [mode, op] of [['image', 'capture.window'], ['text', 'ax.window_text']] as const) {
    for (const event of ['helper', 'lock', 'switch'] as const) {
      const s = await running({ policy: ALL_ON }), before = s.helper[op] as FakeAnswer;
      s.helper[op] = async () => {
        await s.request(mode, 640, 'look_window', 'queued');
        if (event === 'helper') { s.c.helper(false); return err('helper_exited'); }
        if (event === 'lock') s.c.systemPaused(true);
        else {
          s.state.policy = { ...ALL_ON, allowBackgroundImages: false };
          s.c.settingsChanged();
          s.helper[op] = before;
        }
        return before;
      };
      await s.request(mode, 640, 'look_window', 'started');
      await s.beat();
      const errors = Object.fromEntries(s.posts.map(([, b]) => [b.request_id, b.error]));
      const why = event === 'lock' ? 'blocked' : 'capture_failed';
      assert.deepEqual(errors, { started: why, queued: event === 'switch' ? undefined : why }, `${mode} ${event}`);
    }
  }
});

test('a restart drops queued and in-flight reads and lets the next request run before the old answer arrives', async () => {
  const s = await running({ policy: ALL_ON });
  const late = Promise.withResolvers<FakeAnswer>(), shot = s.helper['capture.window'] as FakeAnswer;
  s.helper['capture.window'] = () => late.promise;
  await s.request('image', 640, 'look_window', 'started');
  await s.request('image', 640, 'look_window', 'queued');
  s.c.stop();
  s.c.start('automatic');
  s.helper['capture.window'] = shot;
  await s.request('image', 640, 'look_window', 'new');
  assert.deepEqual(imagePosts(s.posts).map(b => b.request_id), ['new']);
  late.resolve(shot);
  await settle(40);
  assert.equal(s.ops().filter(op => op === 'capture.window').length, 2);
  assert.deepEqual(imagePosts(s.posts).map(b => b.request_id), ['new']);
});

test('a late acceptance cannot suppress the first identical text after an agentd restart', async () => {
  const late = Promise.withResolvers<AgentdReply>(), accepted = { status: 202, body: { accepted: true } };
  const s = await running({ post: (_, body) => body.request_id === 'old' ? late.promise : accepted });
  await s.request('text', 640, 'look_window', 'old');
  s.c.stop();
  s.c.start('automatic');
  late.resolve(accepted);
  await settle(30);
  await s.beat();
  await s.beat();
  assert.deepEqual(textPosts(s.posts).map(b => b.request_id), ['old', null]);
});

test('automatic: a text read before a pause that is over again is not posted; the window is read afresh after it', async () => {
  const s = await running();
  const other = attentionSample({ front: win({ windowId: 641, title: 'other.txt' }) });
  await s.beat(other);
  assert.equal(s.reads(), 1);
  s.c.intake(false);
  s.c.intake(true);
  await s.beat(other);
  assert.equal(textPosts(s.posts).length, 0);
  s.notify({ pid: 702, notification: 'value' });
  await s.advance(5000);
  await s.beat(other);
  assert.equal(textPosts(s.posts).length, 1);
});

test('automatic: a refused watch is asked again every 5 s, not on each beat, and works once Accessibility is granted; a refusal is logged once', async () => {
  const s = setup({ helper: { 'ax.watch': err('permission_denied') } });
  const watches = () => s.requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 702).length;
  s.c.start('automatic');
  await s.beat();
  for (const title of ['a.txt', 'b.txt']) await s.beat(attentionSample({ front: win({ title }) }));
  for (const asked of [1, 2, 3]) {
    assert.equal(watches(), asked);
    await s.advance(4999);
    assert.equal(watches(), asked, 'not before the wait');
    if (asked === 3) s.helper['ax.watch'] = (p) => ok({ watching: p.pid !== null, pid: p.pid });
    await s.advance(1);
  }
  assert.equal(watches(), 4);
  assert.equal(s.reads(), 1);
  assert.equal(s.logs.filter((line) => line.includes('ax.watch failed')).length, 1);
});

test('automatic: nothing without window text consent, locked, or for a blocked front window', async () => {
  for (const [o, s0] of [
    [{ policy: contextPolicy({}) }, attentionSample()],
    [{}, attentionSample({ locked: true })],
    [{}, attentionSample({ secureInput: true })],
    [{}, attentionSample({ frontIncognito: null })],
    [{}, attentionSample({ frontIncognito: true })],
    [{ blacklist: parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] }) }, attentionSample()],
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

test('automatic: the window in front is read once its exclusion is lifted, or its site is another one, under the same title', async () => {
  for (const [host, rules, allowed] of [['bank.com', NO_RULES, 'bank.com'], ['bank.com', parseBlacklist({ domains: ['bank.com'] }), 'docs.com']] as const) {
    const s = setup({ blacklist: parseBlacklist({ domains: ['bank.com'] }) });
    const beat = (urlHost: string) => s.beat(attentionSample({ front: win({ urlHost }) }));
    s.c.start('automatic');
    await beat(host);
    await beat(host);
    assert.equal(s.reads(), 0);
    s.state.blacklist = rules;
    await beat(allowed);
    assert.equal(s.reads(), 1, allowed);
  }
});

test('a request whose answer breaks leaves the ones after it answered', async () => {
  let broken = false;
  const s = await running({ policy: ALL_ON, post: () => {
    if (!broken) return { status: 202, body: {} };
    broken = false;
    throw new Error('broken');
  } });
  broken = true;
  await s.request('image');
  await s.request('image', 640, 'judge', 'r2');
  assert.equal(imagePosts(s.posts).at(-1)?.request_id, 'r2');
});

// ---- look and selection

const TEXTEDIT_TARGET = { title: 'notes.txt', window: { window_id: 640, pid: 702, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } };
const CHROME_TARGET = { title: 'Docs', window: { window_id: 90, pid: 900, app: 'Google Chrome', bundle_id: 'com.google.Chrome', title: 'Docs' } };
/** Our own main window, as `windows.list` and `attention.sample`'s `front` give it. */
const OWN_MAIN = { window_id: 5, pid: 4000, bounds: { x: 0, y: 0, width: 1200, height: 800 }, layer: 0, alpha: 1, title: 'Agentic Complex',
  app_name: 'Agentic Complex', app_id: 'com.example.shell' };
const OWN_FRONT = ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: 4000, name: 'Agentic Complex', app_id: 'com.example.shell', window: OWN_MAIN } });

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
      const s = setup({ policy: ALL_ON, blacklist: NO_RULES, helper: { 'attention.sample': chromeFocused(CHROME), 'windows.list': windows, 'browser.front_tab': answer } });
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

test('with our own window in front, the Chrome window behind it is read while a normal tab names it; incognito, unread or of another window it is not', async () => {
  const elsewhere = ok({ url_host: 'docs.com', incognito: false, window_id: 91 });
  for (const [answer, why] of [[tab('docs.com'), null], [tab(null, true), 'incognito'], [tab(null), 'browser_unknown'],
    [elsewhere, 'browser_unknown']] as const) {
    for (const aware of [false, true]) {
      const s = setup({ policy: ALL_ON, blacklist: NO_RULES, helper: { 'attention.sample': OWN_FRONT, 'windows.list': list(OWN_MAIN, CHROME), 'browser.front_tab': answer } });
      s.state.aware = aware;
      s.c.start('manual');
      const where = `${JSON.stringify(answer)} aware=${aware}`;
      assert.deepEqual(await s.c.lookTarget(), why === null ? CHROME_TARGET : { why }, where);
      await s.request('image', 90, 'look');
      if (why === null) {
        assert.ok(imagePosts(s.posts).some((b) => 'jpeg_base64' in b && b.url_host === 'docs.com'), where);
        continue;
      }
      await s.request('ocr', 90, 'look', 'r2');
      assert.ok(nothingCaptured(s.ops()), where);
      assert.deepEqual(textPosts(s.posts), [], where);
      assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'blocked' }], where);
    }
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
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 90, url_host: null, error: 'blocked' }], where);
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

test('look and an image request: a locked or asleep screen reads nothing, a lock during the capture sends nothing', async () => {
  const locked = setup({ policy: ALL_ON, helper: { 'attention.sample': ok({ ts: 0, locked: true, secure_input: false, front: TEXTEDIT_FRONT }) } });
  assert.deepEqual(await locked.c.lookTarget(), { why: 'paused' });
  assert.ok(!locked.ops().includes('windows.list'));
  locked.helper['attention.sample'] = ok({ ts: 0, locked: true, secure_input: null, front: TEXTEDIT_FRONT });
  locked.requests.length = 0;
  assert.equal((await locked.c.readSelection()).decision.kind, 'refused');
  assert.deepEqual(locked.ops(), ['attention.sample']);
  for (const over of [{ locked: true }, { asleep: true }]) {
    const s = await running({ policy: ALL_ON });
    await s.beat(attentionSample(over));
    s.requests.length = s.posts.length = 0;
    assert.deepEqual(await s.c.lookTarget(), { why: 'paused' }, JSON.stringify(over));
    await s.request('image', 640, 'look');
    assert.ok(!s.ops().includes('capture.window'), JSON.stringify(over));
    assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'blocked' }], JSON.stringify(over));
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

test('an incognito window is refused: a look and a picture; a normal tab of the same browser is read', async () => {
  for (const incognito of [true, false]) {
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
    [{ helper: { 'attention.sample': ok({ secure_input: true }) } }, attentionSample(), '当前处于安全输入状态，未读取内容'],
    [{}, attentionSample({ frontIncognito: true }), '当前为无痕浏览器窗口，未读取内容'],
    [{ blacklist: parseBlacklist({ app_names: ['TextEdit'] }) }, attentionSample(), '当前窗口位于排除名单内，未读取内容'],
    [{ helper: { 'attention.sample': ok({ secure_input: false, focus_clear: true, front: null }) } }, attentionSample({ front: null }), '未检测到有效前台窗口，未读取内容'],
  ];
  for (const [o, s0, message] of cases) {
    const s = setup(o);
    await s.beat(s0);
    assert.deepEqual((await s.c.readSelection()).decision, { kind: 'refused', message });
    assert.ok(!s.ops().includes('ax.selected_text') && !s.ops().includes('clipboard.read'));
  }
});

test('selection: a Chrome page known while screen awareness was on is not read once it is off', async () => {
  for (const [aware, kind] of [[true, 'read'], [false, 'refused']] as const) {
    const s = setup({ helper: { ...CHROME_FRONT, 'ax.selected_text': ok({ text: 'hello' }) } });
    await s.beat(chromeOn('docs.com'));
    s.state.aware = aware;
    const read = s.c.readSelection();
    await settle(30);
    for (let i = 0; i < 3; i++) await s.beat({ ...chromeOn('docs.com'), ...(!aware && { frontIncognito: null }) });
    assert.equal((await read).decision.kind, kind);
    assert.equal(s.ops().includes('ax.selected_text'), aware);
  }
});

test('selection: a window that shows another document since the last beat is judged by the title it has now', async () => {
  for (const [now, kind] of [['Private notes', 'refused'], ['notes.txt', 'read']] as const) {
    const s = setup({ blacklist: parseBlacklist({ titles: ['Private'] }), helper: { 'ax.selected_text': ok({ text: 'hello' }) } });
    await s.beat();
    s.helper['attention.sample'] = (p) => ok({ ts: 0, locked: false, secure_input: false, focus_clear: true,
      front: { ...TEXTEDIT_FRONT, window: { ...TEXTEDIT, title: p.include_titles === true ? now : undefined } } });
    const read = s.c.readSelection();
    await settle(30);
    for (let i = 0; i < 2; i++) await s.beat(attentionSample({ front: win({ title: now }) }));
    assert.equal((await read).decision.kind, kind, now);
    assert.equal(s.ops().includes('ax.selected_text'), kind === 'read', now);
  }
  // The beat it waits for reads no titles while screen awareness is off.
  const s = setup({ blacklist: parseBlacklist({ titles: ['Private'] }), helper: { 'ax.selected_text': ok({ text: 'hello' }) } });
  const read = s.c.readSelection();
  for (let i = 0; i < 2; i++) { await settle(30); await s.beat(attentionSample({ front: win({ title: null }) })); }
  assert.equal((await read).decision.kind, 'read');
});

/** A Store-packaged Notepad window. */
const NOTEPAD = { ...TEXTEDIT, title: 'a.txt', app_name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' };

test('selection: a packaged app excluded by its program file name is refused as computer use refuses it; one of unknown program file is not read', async () => {
  const read = { kind: 'read', read: { source: 'selection', text: 'hello', truncated: false } };
  const excluded = { kind: 'refused', message: '当前窗口位于排除名单内，未读取内容' };
  const unknown = { kind: 'refused', message: '无法确认该浏览器窗口是否为无痕模式，未读取内容' };
  for (const [bundles, exe, decision] of [
    [['notepad.exe'], 'Notepad.exe', excluded],
    [['wordpad.exe'], 'Notepad.exe', read],
    [['notepad.exe'], null, unknown],
  ] as const) {
    const notepad = { ...NOTEPAD, exe };
    const blacklist = parseBlacklist({ bundle_ids: bundles });
    const s = setup({ blacklist, helper: { 'windows.list': list(notepad), 'ax.selected_text': ok({ text: 'hello' }),
      'attention.sample': ok({ ts: 0, locked: false, secure_input: false, focus_clear: true, front: { pid: NOTEPAD.pid, name: NOTEPAD.app_name, app_id: NOTEPAD.app_id, exe, window: notepad } }) } });
    const beat = attentionSample({ front: win({ app: NOTEPAD.app_name, bundleId: NOTEPAD.app_id, exe, pid: NOTEPAD.pid, windowId: NOTEPAD.window_id, title: NOTEPAD.title }), frontIncognito: exe === null ? null : false });
    const answer = s.c.readSelection();
    for (let i = 0; i < 3; i++) await s.beat(beat);
    const at = `${JSON.stringify(bundles)} ${exe}`;
    assert.deepEqual((await answer).decision, decision, at);
    assert.equal(s.ops().includes('ax.selected_text'), decision === read, at);
  }
});

test('selection: a lock or disabling screen reading cancels a pending selection and its clipboard fallback', async () => {
  for (const change of ['lock', 'disable', 'during clipboard'] as const) {
    const s = await running();
    const toggle = () => {
      s.state.reading = false;
      s.c.settingsChanged();
      s.state.reading = true;
      s.c.settingsChanged();
    };
    s.helper['ax.selected_text'] = () => {
      if (change === 'lock') { s.c.systemPaused(true); s.c.systemPaused(false); }
      if (change === 'disable') toggle();
      return ok({ text: null });
    };
    s.helper['clipboard.read'] = () => {
      toggle();
      return ok({ items: [{ types: ['public.utf8-plain-text'], text: 'copied' }] });
    };
    assert.equal((await s.c.readSelection()).decision.kind, 'refused', change);
    assert.equal(s.ops().includes('clipboard.read'), change === 'during clipboard', change);
    s.helper['ax.selected_text'] = ok({ text: 'new' });
    assert.equal((await s.c.readSelection()).decision.kind, 'read', change);
  }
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

test('image request: the window found excluded at the last check before the send is reported, the image is not sent', async () => {
  const s = await running({ policy: ALL_ON });
  let after = 0;
  s.helper['windows.list'] = () => {
    if (s.ops().includes('capture.window') && ++after === 1) s.state.blacklist = parseBlacklist({ app_names: ['TextEdit'] });
    return list(TEXTEDIT, NOTES);
  };
  await s.request('image');
  assert.equal(after, 1);
  assert.deepEqual(imagePosts(s.posts), [{ request_id: 'r1', window_id: 640, url_host: null, error: 'blocked' }]);
});

test('a beat in secure input refuses what a later probe would let out', async () => {
  for (const [secureInput, target] of [[true, { why: 'secure_input' }], [false, TEXTEDIT_TARGET]] as const) {
    const s = setup({ policy: ALL_ON });
    await s.beat(attentionSample({ secureInput }));
    assert.deepEqual(await s.c.lookTarget(), target);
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

test('look: the blacklist is read once the Accessibility check returned, and a window id that moved to another process names none', async () => {
  const s = setup({ policy: ALL_ON });
  s.helper['permissions.status'] = () => {
    s.state.blacklist = parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] });
    return ok({ accessibility: 'granted' });
  };
  assert.deepEqual(await s.c.lookTarget(), { why: 'blacklisted' });
  let lists = 0;
  const t = setup({ policy: ALL_ON, helper: { 'windows.list': () => (lists++ === 0 ? list(TEXTEDIT, NOTES) : list({ ...TEXTEDIT, pid: 703 }, NOTES)) } });
  assert.deepEqual(await t.c.lookTarget(), { why: 'no_focus' });
});

// ---- a picked window

const PICKED = TEXTEDIT_TARGET.window;

test('a picked window: a change before, during or after its capture gives its reason and no picture; another window in front changes nothing', async () => {
  type S = ReturnType<typeof setup>;
  const listed = (...windows: Record<string, unknown>[]) => (s: S) => { s.helper['windows.list'] = list(...windows); };
  const changes: [string, (s: S) => void, string | null][] = [
    ['another window in front', (s) => { s.helper['attention.sample'] = ok({ ts: 0, locked: false, secure_input: false, focus_clear: true,
      front: { pid: 800, name: 'Notes', app_id: 'com.apple.Notes', window: NOTES } }); }, null],
    ['closed', listed(NOTES), 'window_gone'],
    ['closed and one of the same name opened', listed({ ...TEXTEDIT, window_id: 641 }), 'window_gone'],
    ['of another process', listed({ ...TEXTEDIT, pid: 703 }), 'window_gone'],
    ['of another program', listed({ ...TEXTEDIT, app_id: 'com.example.other' }), 'window_gone'],
    ['of no known program', listed({ ...TEXTEDIT, app_id: null }), 'unidentified'],
    ['window list not read', (s) => { s.helper['windows.list'] = err('helper_exited'); }, 'unidentified'],
    ['excluded', (s) => { s.state.blacklist = parseBlacklist({ app_names: ['TextEdit'] }); }, 'blacklisted'],
    ['blacklist not read', (s) => { s.state.blacklist = HIDE_ALL; }, 'blacklist_unreadable'],
    ['secure input', (s) => { s.helper['attention.sample'] = ok({ ts: 0, locked: false, secure_input: true, front: TEXTEDIT_FRONT }); }, 'secure_input'],
    ['screen off', (s) => s.c.systemPaused(true), 'paused'],
  ];
  for (const [name, change, why] of changes) {
    for (const moment of ['before', 'during', 'send'] as const) {
      const s = setup(), shot = s.helper['capture.window'] as FakeAnswer, where = `${name} ${moment}`;
      if (moment === 'before') change(s);
      s.helper['capture.window'] = () => { if (moment === 'during') change(s); return shot; };
      const picture = await s.c.windows.picture(PICKED, () => true);
      assert.deepEqual(picture, why === null || moment === 'send' ? { image: 'SlBFRw==' } : { why }, where);
      const captures = s.requests.filter(([op]) => op === 'capture.window').map(([, p]) => [p.window_id, p.max_long_side]);
      assert.deepEqual(captures, why !== null && moment === 'before' ? [] : [[640, 1920]], where);
      if (moment !== 'send') continue;
      change(s);
      assert.equal(await s.c.windows.refusal(PICKED, () => true), why, where);
    }
  }
});

test('a picked window: no Screen Recording grant is told from a failed capture, and a caller that stops gets no picture', async () => {
  for (const code of ['permission_denied', 'capture_failed']) {
    const s = setup({ helper: { 'capture.window': err(code) } });
    assert.deepEqual(await s.c.windows.picture(PICKED, () => true), { why: code });
  }
  const s = setup(), shot = s.helper['capture.window'] as FakeAnswer;
  let on = true;
  s.helper['capture.window'] = () => { on = false; return shot; };
  assert.deepEqual(await s.c.windows.picture(PICKED, () => on), { why: 'paused' });
});

test('a picked window: a browser is refused without asking for its page, a packaged app of unknown program too', async () => {
  for (const [window, why] of [[CHROME, 'browser'], [{ ...TEXTEDIT, app_id: 'org.mozilla.firefox' }, 'browser'],
    [{ ...NOTEPAD, app_id: 'Example.Browser_abc!App', exe: 'Firefox.exe' }, 'browser'], [{ ...NOTEPAD, exe: null }, 'browser_unknown']] as const) {
    const s = setup({ helper: { ...CHROME_FRONT, 'windows.list': list(window), 'browser.front_tab': tab('docs.com') } });
    const picked = { window_id: window.window_id, pid: window.pid, bundle_id: window.app_id };
    assert.deepEqual(await s.c.windows.picture(picked, () => true), { why });
    assert.ok(!s.ops().includes('browser.front_tab') && nothingCaptured(s.ops()), window.app_id);
  }
});
