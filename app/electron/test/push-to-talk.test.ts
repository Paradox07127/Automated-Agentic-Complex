// 按住说话 (src/common/push-to-talk.ts), on a fake clock, a fake platform helper
// and a fake agentd: one test per branch. Nothing here reaches a microphone, a hot key or a permission prompt.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  END_SILENCE_MS, type HelperAnswer, HINT, NO_SPEECH_MS, normalizeTranscript, PREWARM_COOLDOWN_MS, PushToTalk, rejectedHint, replyLocale,
  speechLocale, type VoiceHint, type SharedVoicePress,
} from '../src/common/push-to-talk.ts';
import { TurnMarks } from '../src/common/turn-marks.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });

/** A hint as a phase; a download has none. */
function pushToTalkState(hint: VoiceHint | null): { phase: string; partial?: string; error?: string } | null {
  if (hint === null) return { phase: 'idle' };
  switch (hint.kind) {
    case 'downloading': return null;
    case 'listening': return { phase: 'listening', partial: hint.text };
    case 'sent': return { phase: 'sent', partial: hint.text };
    case 'discarded': return { phase: 'error', error: hint.reason };
    case 'micDenied': return { phase: 'error', error: 'mic_denied' };
    case 'downloadAsk': case 'downloaded': case 'downloadFailed': return null;
  }
}

type Answer = HelperAnswer | ((params: Record<string, unknown>) => HelperAnswer | Promise<HelperAnswer>);
type AgentdAnswer = { status: number; body: unknown } | 'down' | (() => Promise<{ status: number; body: unknown }>)
  | (() => { status: number; body: unknown });

/** A promise settled from outside, for an answer that comes later. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { onDockEnd?: () => void; sharedVoice?: () => SharedVoicePress | null; name?: string; helper?: Record<string, Answer>; ops?: string[]; agentd?: Record<string, AgentdAnswer>;
  marks?: TurnMarks; locale?: () => Promise<string>; platform?: 'mac' | 'windows'; micDevice?: () => string;
  frontWindow?: () => Promise<{ windowId: number; pid: number } | null>; prewarm?: () => Promise<unknown> | void } = {}) {
  let clock = 1_800_000_000_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const requests: [string, Record<string, unknown>][] = [];
  /** The last abort signal sent with each op. */
  const signals = new Map<string, AbortSignal>();
  const posts: [string, unknown][] = [];
  /** The headers of each post, in `posts`' order. */
  const headers: (Record<string, string> | undefined)[] = [];
  const stops: (number | undefined)[] = [];
  const hints: (VoiceHint | null)[] = [];
  const logs: string[] = [];
  /** Esc's holds and releases, and the press of the one held. */
  const escape = { calls: [] as string[], pressed: null as (() => void) | null };
  const helper: Record<string, Answer> = {
    'ptt.register': ok({ registered: true }), 'ptt.unregister': ok({ unregistered: true }),
    'permissions.status': ok({ microphone: 'granted' }),
    'speech.model': ok({ state: 'ready', bytes: null, source: 'apple' }),
    'speech.fetch': (p) => ok({ session: p.session }),
    'mic.start': (p) => ok({ session: p.session, locale: 'zh-CN', sample_rate: 48000 }),
    'mic.stop': (p) => ok({ session: p.session, text: '  明天 下午\n三点 开会 ', duration_ms: 900 }),
    ...o.helper,
  };
  /** `hello.ops`: every op the fake answers, unless the test names fewer. */
  const advertised = o.ops ?? ['hello', 'cancel', 'shutdown', ...Object.keys(helper)];
  const agentd: Record<string, AgentdAnswer> = {
    'POST /turn/cancel': { status: 202, body: { generation: 7 } },
    'POST /chat/prewarm': { status: 200, body: { ready: true } },
    'POST /say': { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } },
    ...o.agentd,
  };
  const ptt = new PushToTalk(o.name ?? 'control+option+space', {
    helper: {
      hello: { ops: advertised },
      request: async (op, params = {}, signal) => {
        requests.push([op, params]);
        if (signal) signals.set(op, signal);
        const a = helper[op];
        if (a === undefined || !advertised.includes(op)) return err('unsupported');
        return typeof a === 'function' ? a(params) : a;
      },
    },
    agentd: async (method, path, json, sent) => {
      posts.push([`${method} ${path}`, json]);
      headers.push(sent);
      const a = agentd[`${method} ${path}`];
      if (a === undefined || a === 'down') throw new Error('connect ECONNREFUSED');
      const r = typeof a === 'function' ? await a() : a;
      return { status: r.status, body: JSON.stringify(r.body) };
    },
    stopSpeech: (g) => stops.push(g),
    onHint: (h) => hints.push(h),
    locale: o.locale ?? (async () => 'zh-CN'),
    now: () => clock,
    after: (ms, fn) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    log: (line) => logs.push(line),
    escape: {
      hold: (pressed) => {
        escape.calls.push('hold');
        escape.pressed = pressed;
      },
      release: () => {
        escape.calls.push('release');
        escape.pressed = null;
      },
    },
    ...(o.marks && { marks: o.marks }),
    ...(o.platform && { platform: o.platform }),
    ...(o.micDevice && { micDevice: o.micDevice }),
    sharedVoice: o.sharedVoice, onDockEnd: o.onDockEnd,
    ...(o.frontWindow && { frontWindow: o.frontWindow }),
    ...(o.prewarm && { prewarm: o.prewarm }),
  });
  const s = {
    ptt, requests, signals, posts, headers, stops, hints, logs, settle, escape,
    ops: () => requests.map(([op]) => op),
    /** The hints so far as phases; a download has none. */
    states: () => hints.map(pushToTalkState),
    last: () => pushToTalkState(hints.at(-1) ?? null),
    async advance(ms: number) {
      clock += ms;
      for (const t of timers) if (t.live && t.at <= clock) { t.live = false; t.fn(); }
      await settle(20);
    },
    async up() {
      ptt.helper(true);
      ptt.agentd(true);
      await settle(20);
    },
    async event(name: string, data: Record<string, unknown> = {}) {
      ptt.event(name, data);
      await settle(20);
    },
    /** Down, `ms` held, up. */
    async hold(ms: number) {
      await s.event('ptt.down');
      await s.advance(ms);
      await s.event('ptt.up');
    },
  };
  return s;
}

test('the destination belongs to a single press and never starts ordinary ASR on a live turn', async () => {
  const calls: string[] = [];
  let route: SharedVoicePress | null = action => calls.push(action);
  const s = setup({ name: 'right_option', sharedVoice: () => route, frontWindow: async () => { calls.push('look'); return null; } });
  await s.up();
  await s.event('ptt.down');
  await s.event('ptt.typed');
  await s.event('ptt.up');
  assert.deepEqual(calls, []);
  await s.event('ptt.down');
  await s.advance(190);
  route = null;
  await s.event('ptt.up');
  assert.deepEqual(calls, ['start', 'stop']);
  assert.deepEqual(s.posts, []);
  assert.equal(s.ops().includes('mic.start'), false);
  await s.hold(900);
  await s.advance(900);
  assert.equal(s.ops().filter(n => n === 'mic.start').length, 1);
  assert.equal(calls.filter(n => n === 'look').length, 1);
});

test('a rejected panel press clears the correct owner without sending it or releasing a different key', async () => {
  const calls: string[] = [], aborts: (() => void)[] = [];
  const s = setup({ sharedVoice: () => (action, aborted) => {
    calls.push(action);
    if (aborted) aborts.push(aborted);
  }, onDockEnd: () => calls.push('dock-idle') });
  await s.up();
  assert.equal(s.ptt.canShare, true);
  s.ptt.talk('start');
  await s.event('ptt.down');
  await s.event('ptt.up');
  assert.equal(s.ptt.held, true);
  aborts[0]();
  assert.deepEqual(calls, ['start', 'dock-idle']);
  assert.equal(s.ptt.held, false);
  s.ptt.tap();
  aborts[0]();
  s.ptt.talk('stop');
  assert.equal(s.ptt.held, true);
  aborts[1]();
  assert.deepEqual(s.escape.calls, ['hold', 'release']);
  await s.event('ptt.down');
  s.ptt.talk('stop');
  assert.equal(s.ptt.held, true);
  s.ptt.hotkeySaved('');
  await s.settle(12);
  assert.equal(s.ptt.canShare, false);
  assert.equal(s.ptt.held, false);
  assert.deepEqual(calls, ['start', 'dock-idle', 'start', 'start', 'discard']);
  assert.deepEqual(s.posts, []);
});

test('leaving a sharing session, typing or losing the helper discards the held command', async () => {
  const calls: string[] = [];
  const s = setup({ name: 'right_option', sharedVoice: () => action => calls.push(action) });
  await s.up();
  s.ptt.talk('start');
  s.ptt.endSharing();
  s.ptt.talk('stop');
  await s.event('ptt.down');
  await s.advance(180);
  await s.event('ptt.typed');
  await s.event('ptt.up');
  s.ptt.tap();
  s.escape.pressed?.();
  await s.event('ptt.down');
  await s.advance(190);
  s.ptt.helper(false);
  assert.deepEqual(calls, ['start', 'discard', 'start', 'discard', 'start', 'discard', 'start', 'discard']);
  assert.deepEqual(s.posts, []);
  assert.equal(s.ptt.held, false);
});

test('a tap on the shared bar asks it to end on silence; a hold of the key does not', async () => {
  const calls: [string, unknown][] = [];
  const s = setup({ sharedVoice: () => (action, _cancelled, options) => calls.push([action, options]) });
  await s.up();
  s.ptt.tap();
  s.ptt.tap();
  await s.event('ptt.down');
  await s.event('ptt.up');
  assert.deepEqual(calls.filter(([action]) => action === 'start'), [['start', { tap: true }], ['start', { tap: false }]]);
  assert.ok(!s.ops().includes('mic.start'));
});

test('a denied microphone on 说话 goes 1.5 s after the hover button is let go', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ microphone: 'denied' }) } });
  await s.up();
  s.ptt.talk('start');
  await s.settle(20);
  assert.deepEqual(s.last(), { phase: 'error', error: 'mic_denied' });
  await s.advance(3000);
  assert.deepEqual(s.last(), { phase: 'error', error: 'mic_denied' }, 'held: it stays');
  s.ptt.talk('stop');
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('normalizeTranscript collapses whitespace, drops it between Chinese characters and cuts to 2000 code points', () => {
  assert.equal(normalizeTranscript('  明天 下午\n三点 开会 '), '明天下午三点开会');
  assert.equal(normalizeTranscript('open  the\tfile'), 'open the file');
  assert.equal(normalizeTranscript('好的 OK 走'), '好的 OK 走');
  assert.equal(normalizeTranscript('你好， 世界'), '你好，世界');
  assert.equal(normalizeTranscript(' \n '), '');
  assert.equal([...normalizeTranscript('𠀀'.repeat(2001))].length, 2000);
});

test('speechLocale: a reply language takes its locale; auto, harness and none take the display language\'s', () => {
  assert.equal(speechLocale('zh-Hans', 'en'), 'zh-CN');
  assert.equal(speechLocale('en', 'zh-Hans'), 'en-US');
  assert.equal(speechLocale('ja', 'zh-Hans'), 'ja-JP');
  assert.equal(speechLocale(null, 'ja'), 'ja-JP');
  assert.equal(speechLocale('auto', 'en'), 'en-US');
  assert.equal(speechLocale('harness', 'zh-Hans'), 'zh-CN');
});

test('replyLocale follows the language she replies in now; 按内核设置, no character agent, agentd down or refusing takes the display language', async () => {
  const read = (reply: { status: number; body: Record<string, unknown> | null } | 'down') => replyLocale(async (method, path) => {
    assert.equal(`${method} ${path}`, 'GET /state');
    if (reply === 'down') throw new Error('connect ECONNREFUSED');
    return reply;
  }, 'en');
  assert.equal(await read({ status: 200, body: { reply_language: 'ja' } }), 'ja-JP');
  assert.equal(await read({ status: 200, body: { reply_language: 'zh-Hans' } }), 'zh-CN');
  // /state names no language under 按内核设置 or while no character agent runs.
  assert.equal(await read({ status: 200, body: { reply_language: null } }), 'en-US');
  assert.equal(await read({ status: 503, body: { error: 'starting' } }), 'en-US');
  assert.equal(await read('down'), 'en-US');
});

test('replyLocale under 跟随对话 records in the language agentd pinned from the chat, not the display language', async () => {
  // /state reply_language is the pinned language under auto: the chat turned to Japanese on a Chinese display.
  const locale = await replyLocale(async (method, path) => (`${method} ${path}` === 'GET /state'
    ? { status: 200, body: { reply_language: 'ja' } }
    : { status: 200, body: { reply_language: 'auto' } }), 'zh-Hans');
  assert.equal(locale, 'ja-JP');
});

test('mic.start goes out with the press\'s locale once it is read', async () => {
  const locale = later<string>();
  const s = setup({ locale: () => locale.promise });
  await s.up();
  await s.event('ptt.down');
  assert.ok(!s.ops().includes('mic.start'), 'not before the locale is read');
  locale.resolve('ja-JP');
  await s.settle(20);
  const start = s.requests.find(([op]) => op === 'mic.start')!;
  assert.equal(start[1].locale, 'ja-JP');
});

test('mic.start names the microphone saved at the press, and none while 跟随系统 is saved', async () => {
  let saved = 'USB-Headset';
  const s = setup({ micDevice: () => saved });
  await s.up();
  await s.hold(500);
  saved = '';
  await s.hold(500);
  const starts = s.requests.filter(([op]) => op === 'mic.start').map(([, p]) => p.device ?? null);
  assert.deepEqual(starts, ['USB-Headset', null]);
});

test('a release before the locale is read opens no microphone and shows 按住不到 0.3 秒 like a quick tap', async () => {
  const locale = later<string>();
  const s = setup({ locale: () => locale.promise });
  await s.up();
  await s.hold(500);
  locale.resolve('zh-CN');
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('mic.stop'));
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.tooShort });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('a release while speech.model is read opens no microphone and shows 按住不到 0.3 秒 like a quick tap', async () => {
  const model = later<HelperAnswer>();
  const s = setup({ helper: { 'speech.model': () => model.promise } });
  await s.up();
  await s.hold(500);
  model.resolve(ok({ state: 'ready', bytes: null, source: 'apple' }));
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('mic.stop'), s.ops().join(' '));
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.tooShort });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('a refused /say shows the short recovery for a role runtime, the code\'s sentence, or 没发出去', () => {
  assert.equal(rejectedHint('native_login_required', 'codex'), 'AI 引擎未登录：请在终端运行 codex login 后重试');
  assert.equal(rejectedHint('local_runtime_missing', null), '未检测到 Codex CLI 或 ACP 智能体');
  assert.equal(rejectedHint('switching', null), '正在切换角色，消息未发送');
  assert.equal(rejectedHint('whatever', null), HINT.notSent);
});

test('the hot key registers once agentd and the helper run, again after each helper restart, and goes when agentd stops', async () => {
  const s = setup();
  s.ptt.helper(true);
  await s.settle(20);
  assert.deepEqual(s.ops(), [], 'not before agentd runs');
  s.ptt.agentd(true);
  await s.settle(20);
  assert.deepEqual(s.requests[0], ['ptt.register', { combo: 'control+option+space' }]);
  assert.equal(s.ptt.voice, 'on');
  s.ptt.helper(false);
  s.ptt.helper(true);
  await s.settle(20);
  assert.deepEqual(s.ops().filter((op) => op.startsWith('ptt.')), ['ptt.register', 'ptt.register']);
  s.ptt.agentd(false);
  await s.settle(20);
  assert.deepEqual(s.ops().filter((op) => op.startsWith('ptt.')), ['ptt.register', 'ptt.register', 'ptt.unregister']);
});

test('a helper whose hello.ops lacks the hot key or recording ops gets no registration, and voice is off', async () => {
  const windows = ['hello', 'cancel', 'shutdown', 'permissions.status', 'permissions.request', 'capture.window'];
  for (const ops of [windows, [...windows, 'ptt.register', 'ptt.unregister'], [...windows, 'mic.start', 'mic.stop'],
    [...windows, 'ptt.register', 'ptt.unregister', 'mic.start', 'mic.stop']]) {
    const s = setup({ ops });
    await s.up();
    assert.deepEqual(s.ops(), [], `requests with ops ${ops.join(' ')}`);
    assert.equal(s.ptt.voice, 'off', `voice with ops ${ops.join(' ')}`);
    assert.equal(s.ptt.failedHotkey, null);
  }
});

test('voice is off while no helper runs', async () => {
  const s = setup();
  s.ptt.agentd(true);
  await s.settle(20);
  assert.equal(s.ptt.voice, 'off');
  await s.up();
  assert.equal(s.ptt.voice, 'on');
  s.ptt.helper(false);
  assert.equal(s.ptt.voice, 'off');
});

test('a hot key the helper refuses is the failed one and is logged', async () => {
  const s = setup({ helper: { 'ptt.register': err('hotkey_taken') } });
  await s.up();
  assert.equal(s.ptt.failedHotkey, 'control+option+space');
  assert.ok(s.logs.includes('VOICE hotkey_failed control+option+space code=hotkey_taken'), s.logs.join('\n'));
});

test('a launch name that is no hot key registers nothing and voice is off', async () => {
  const s = setup({ name: 'hyper+k' });
  await s.up();
  assert.deepEqual(s.ops(), []);
  assert.equal(s.ptt.voice, 'off');
  assert.ok(s.logs.includes('VOICE bad_hotkey hyper+k'));
});

test('a saved name replaces the key; an empty one turns push-to-talk off; one that is no hot key keeps the current key', async () => {
  const s = setup();
  const keys = () => s.requests.filter(([op]) => op.startsWith('ptt.'));
  await s.up();
  s.ptt.hotkeySaved('right_option');
  await s.settle(20);
  assert.deepEqual(keys().slice(1), [['ptt.unregister', {}], ['ptt.register', { combo: 'right_option' }]]);
  s.ptt.hotkeySaved('hyper+k');
  await s.settle(20);
  assert.equal(keys().length, 3);
  assert.ok(s.logs.includes('VOICE bad_hotkey hyper+k'));
  s.ptt.hotkeySaved('');
  await s.settle(20);
  assert.deepEqual(keys().at(-1), ['ptt.unregister', {}]);
  assert.equal(s.ptt.voice, 'off');
  assert.ok(s.logs.includes('VOICE hotkey cleared'));
  s.ptt.hotkeySaved('control+option+v');
  await s.settle(20);
  assert.deepEqual(keys().at(-1), ['ptt.register', { combo: 'control+option+v' }]);
});

test('a hold barges in, records and sends the transcript to POST /say as voice with its timing; the hint lingers 1.5 s', async () => {
  const s = setup();
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual(s.stops, [undefined, 7], 'stop_speech at once, then with the new turn generation');
  assert.deepEqual(s.posts[0], ['POST /turn/cancel', { reason: 'barge_in' }]);
  const start = s.requests.find(([op]) => op === 'mic.start')!;
  assert.deepEqual(start[1], { session: start[1].session, locale: 'zh-CN', level_events: true });
  assert.equal(typeof start[1].session, 'string');
  assert.deepEqual(s.last(), { phase: 'listening', partial: '' });
  await s.event('mic.level', { session: start[1].session, rms: 0.1 });
  await s.event('speech.partial', { session: start[1].session, text: '明天下午' });
  await s.event('speech.partial', { session: 'other', text: '不是这次的' });
  assert.deepEqual(s.last(), { phase: 'listening', partial: '明天下午' });
  const hint = s.hints.at(-1) as Extract<VoiceHint, { kind: 'listening' }>;
  assert.equal(hint.levels.length, 1);
  assert.ok(Math.abs(hint.levels[0]! - 0.6) < 1e-9, 'log scale over the 50 dB above −50 dBFS');
  await s.advance(900);
  await s.event('ptt.up');
  assert.deepEqual(s.requests.find(([op]) => op === 'mic.stop')![1], { session: start[1].session });
  const t = 1_800_000_000_000;
  assert.deepEqual(s.posts[1], ['POST /chat/prewarm', {}]);
  assert.deepEqual(s.posts[2], ['POST /say', { text: '明天下午三点开会', source: 'voice',
    voice_timing: { pressed_ms: t, released_ms: t + 900, final_ms: t + 900 } }]);
  assert.deepEqual(s.last(), { phase: 'sent', partial: '明天下午三点开会' });
  await s.advance(1499);
  assert.equal(s.last()?.phase, 'sent');
  await s.advance(1);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('a hold sends the window in front at its press as look_window, though another came to the front before the release', async () => {
  let front: { windowId: number; pid: number } | null = { windowId: 77, pid: 501 };
  const s = setup({ frontWindow: async () => front });
  await s.up();
  await s.event('ptt.down');
  front = { windowId: 90, pid: 600 };
  await s.advance(900);
  await s.event('ptt.up');
  assert.deepEqual(s.posts.find(([p]) => p === 'POST /say')?.[1], { text: '明天下午三点开会', source: 'voice',
    voice_timing: { pressed_ms: 1_800_000_000_000, released_ms: 1_800_000_000_900, final_ms: 1_800_000_000_900 },
    look_window: { window_id: 77, pid: 501 } });
  front = null;
  await s.advance(2000);
  await s.hold(900);
  assert.ok(!('look_window' in (s.posts.filter(([p]) => p === 'POST /say')[1]![1] as Record<string, unknown>)), 'none in front');
});

test('a front window read at the press that answers only after the release still goes with its /say', async () => {
  const read = later<{ windowId: number; pid: number } | null>();
  const s = setup({ frontWindow: () => read.promise });
  await s.up();
  await s.hold(900);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 0);
  read.resolve({ windowId: 77, pid: 501 });
  await s.settle(20);
  assert.deepEqual((s.posts.find(([p]) => p === 'POST /say')?.[1] as Record<string, unknown>).look_window, { window_id: 77, pid: 501 });
});

test('按一下说话 sends the window in front at its first tap, not at the tap or silence that ends it', async () => {
  let front: { windowId: number; pid: number } | null = { windowId: 77, pid: 501 };
  const s = setup({ name: 'right_option', frontWindow: async () => front });
  await s.up();
  s.ptt.tap();
  await s.settle(20);
  front = { windowId: 90, pid: 600 };
  await s.advance(1400);
  s.ptt.tap();
  await s.settle(20);
  assert.deepEqual((s.posts.find(([p]) => p === 'POST /say')?.[1] as Record<string, unknown>).look_window, { window_id: 77, pid: 501 });
  front = null;
  await s.advance(2000);
  s.ptt.tap();
  await s.settle(20);
  await s.advance(1400);
  const start = s.requests.filter(([op]) => op === 'mic.start').at(-1)!;
  await s.event('mic.silence', { session: start[1].session, heard: true });
  const says = s.posts.filter(([p]) => p === 'POST /say');
  assert.equal(says.length, 2);
  assert.ok(!('look_window' in (says[1]![1] as Record<string, unknown>)), 'none in front');
});

test('a barge-in agentd does not take stops the speech once and logs the status', async () => {
  for (const [answer, status] of [[{ status: 409, body: { error: 'x' } }, 409], ['down', 0]] as const) {
    const s = setup({ agentd: { 'POST /turn/cancel': answer } });
    await s.up();
    await s.event('ptt.down');
    assert.deepEqual(s.stops, [undefined]);
    assert.ok(s.logs.includes(`VOICE barge_in status=${status}`), s.logs.join('\n'));
  }
});

test('right Option alone waits out the 0.15 s window; a release inside it barges in and shows 按住不到 0.3 秒', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  await s.hold(100);
  assert.deepEqual(s.ops(), ['ptt.register', 'permissions.status'], 'only the grant read after registering');
  assert.deepEqual(s.stops, [undefined, 7]);
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.tooShort });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
  await s.event('ptt.down');
  await s.advance(149);
  assert.ok(!s.ops().includes('mic.start'));
  await s.advance(1);
  assert.ok(s.ops().includes('mic.start'));
});

test('说话 on the hover buttons: start records at once, without right Option\'s window, and stop sends it like a release', async () => {
  const s = setup({ name: 'right_option' });
  s.ptt.talk('start');
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start'));
  assert.deepEqual(s.logs.filter((l) => l.startsWith('VOICE talk')), ['VOICE talk unavailable']);
  await s.up();
  s.ptt.talk('start');
  await s.settle(20);
  assert.ok(s.ops().includes('mic.start'));
  assert.equal(s.ptt.held, true);
  await s.advance(900);
  s.ptt.talk('stop');
  await s.settle(20);
  assert.equal(s.ptt.held, false);
  assert.deepEqual(s.posts.find(([p]) => p === 'POST /say')?.[1], { text: '明天下午三点开会', source: 'voice',
    voice_timing: { pressed_ms: 1_800_000_000_000, released_ms: 1_800_000_000_900, final_ms: 1_800_000_000_900 } });
});

test('按一下说话: a tap records at once with the silence the helper ends on, holds Esc, and mic.silence after speech sends it', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  s.ptt.tap();
  await s.settle(20);
  const start = s.requests.find(([op]) => op === 'mic.start')!;
  assert.deepEqual(start[1], { session: start[1].session, locale: 'zh-CN', level_events: true, end_silence_ms: END_SILENCE_MS,
    no_speech_ms: NO_SPEECH_MS });
  assert.deepEqual([END_SILENCE_MS, NO_SPEECH_MS], [800, 8000]);
  assert.deepEqual(s.stops, [undefined, 7], 'a barge-in as a hold\'s');
  assert.deepEqual(s.escape.calls, ['hold']);
  assert.equal(s.ptt.held, true, 'the user speaks');
  assert.deepEqual(s.last(), { phase: 'listening', partial: '' });
  await s.advance(1400);
  await s.event('mic.silence', { session: 'other', heard: true });
  assert.ok(!s.ops().includes('mic.stop'), 'another session\'s');
  await s.event('mic.silence', { session: start[1].session, heard: true });
  assert.deepEqual(s.requests.find(([op]) => op === 'mic.stop')![1], { session: start[1].session });
  const t = 1_800_000_000_000;
  assert.deepEqual(s.posts.find(([p]) => p === 'POST /say')?.[1], { text: '明天下午三点开会', source: 'voice',
    voice_timing: { pressed_ms: t, released_ms: t + 1400, final_ms: t + 1400 } });
  assert.deepEqual(s.last(), { phase: 'sent', partial: '明天下午三点开会' });
  assert.deepEqual(s.escape.calls, ['hold', 'release']);
  assert.equal(s.ptt.held, false);
});

test('按一下说话: a second tap while listening sends at once; a tap while it stops or a hold records does nothing', async () => {
  const s = setup();
  await s.up();
  s.ptt.tap();
  await s.advance(900);
  s.ptt.tap();
  await s.settle(20);
  assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p.discard), [undefined]);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  assert.deepEqual(s.escape.calls, ['hold', 'release']);

  const held = setup();
  await held.up();
  await held.event('ptt.down');
  held.ptt.tap();
  await held.settle(20);
  assert.equal(held.ops().filter((op) => op === 'mic.start').length, 1);
  assert.deepEqual(held.escape.calls, [], 'a hold holds no Esc');
  assert.ok(held.logs.includes('VOICE tap busy'));
});

test('按一下说话: Esc drops the recording, sends nothing and takes the hint away at once; before the microphone opens it opens none', async () => {
  const s = setup();
  await s.up();
  s.ptt.tap();
  await s.advance(900);
  s.escape.pressed!();
  await s.settle(20);
  const stop = s.requests.find(([op]) => op === 'mic.stop')!;
  assert.equal(stop[1].discard, true);
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'idle' });
  assert.deepEqual(s.escape.calls, ['hold', 'release']);
  assert.ok(s.logs.includes('VOICE tap cancelled'));

  let started = later<HelperAnswer>();
  const early = setup({ helper: { 'mic.start': () => started.promise } });
  await early.up();
  early.ptt.tap();
  await early.settle(20);
  early.escape.pressed!();
  started.resolve(ok({ session: 's', locale: 'zh-CN', sample_rate: 48000 }));
  await early.settle(20);
  assert.deepEqual(early.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p.discard), [true]);
  assert.ok(!early.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(early.last(), { phase: 'idle' });

  const locale = later<string>();
  const before = setup({ locale: () => locale.promise });
  await before.up();
  before.ptt.tap();
  await before.settle(20);
  before.escape.pressed!();
  locale.resolve('zh-CN');
  await before.settle(20);
  assert.ok(!before.ops().includes('mic.start'), 'cancelled while the locale was read');
  assert.deepEqual(before.last(), { phase: 'idle' });
  assert.deepEqual(before.escape.calls, ['hold', 'release']);
});

test('按一下说话: no speech by no_speech_ms (mic.silence unheard) drops the recording and shows 没听清', async () => {
  const s = setup();
  await s.up();
  s.ptt.tap();
  await s.advance(8000);
  const start = s.requests.find(([op]) => op === 'mic.start')!;
  await s.event('mic.silence', { session: start[1].session, heard: false });
  assert.deepEqual(s.requests.find(([op]) => op === 'mic.stop')![1], { session: start[1].session, discard: true });
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.nothingHeard });
  assert.deepEqual(s.escape.calls, ['hold', 'release']);
  assert.equal(s.ptt.held, false);
});

test('按一下说话 is unavailable while agentd or a capable helper is not running; a microphone that does not start lets Esc go', async () => {
  const s = setup();
  s.ptt.tap();
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start'));
  assert.deepEqual(s.escape.calls, []);
  assert.ok(s.logs.includes('VOICE tap unavailable'));
  const busy = setup({ helper: { 'mic.start': err('mic_busy') } });
  await busy.up();
  busy.ptt.tap();
  await busy.settle(20);
  assert.deepEqual(busy.escape.calls, ['hold', 'release']);
  assert.equal(busy.ptt.held, false);
  assert.equal(busy.last()?.phase, 'error');
});

test('a hold under 0.3 s records but sends nothing and shows 按住不到 0.3 秒', async () => {
  const s = setup();
  await s.up();
  await s.hold(200);
  assert.ok(s.ops().includes('mic.stop'));
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.tooShort });
  assert.ok(s.logs.includes('VOICE discarded'));
});

test('nothing recognized sends nothing and shows 没听清', async () => {
  const s = setup({ helper: { 'mic.stop': (p) => ok({ session: p.session, text: ' ', duration_ms: 800 }) } });
  await s.up();
  await s.hold(800);
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: HINT.nothingHeard });
});

test('a release while the microphone starts stops it once it runs; a press again before that keeps it going', async () => {
  let started = later<HelperAnswer>();
  const s = setup({ helper: { 'mic.start': () => started.promise } });
  await s.up();
  await s.hold(500);
  assert.ok(!s.ops().includes('mic.stop'));
  started.resolve(ok({ session: 's', locale: 'zh-CN', sample_rate: 48000 }));
  await s.settle(20);
  assert.ok(s.ops().includes('mic.stop'), 'stopped as soon as it started');
  assert.equal(s.posts.at(-1)![0], 'POST /say');

  started = later<HelperAnswer>();
  const again = setup({ helper: { 'mic.start': () => started.promise } });
  await again.up();
  await again.hold(300);
  await again.event('ptt.down');
  started.resolve(ok({ session: 's', locale: 'zh-CN', sample_rate: 48000 }));
  await again.settle(20);
  assert.ok(!again.ops().includes('mic.stop'), 'held again');
  assert.equal(again.last()?.phase, 'listening');
});

test('a press while recording or stopping is ignored', async () => {
  const s = setup();
  await s.up();
  await s.event('ptt.down');
  await s.event('ptt.down');
  assert.equal(s.ops().filter((op) => op === 'mic.start').length, 1);
  assert.equal(s.stops.length, 2);
});

test('a microphone that does not start says why for 1.5 s and sends nothing; permission_denied is the denied card', async () => {
  for (const [code, shown] of [['mic_busy', '麦克风被其他应用占用'], ['no_audio_device', '未检测到可用的麦克风设备'],
    ['locale_unsupported', '当前语言不支持语音识别'], ['asr_unavailable', '语音识别不可用'], ['internal', '语音输入未能启动']] as const) {
    const s = setup({ helper: { 'mic.start': err(code) } });
    await s.up();
    await s.event('ptt.down');
    assert.deepEqual(s.last(), { phase: 'error', error: shown }, code);
    assert.ok(s.logs.includes(`VOICE failed mic.start ${code}`), s.logs.join('\n'));
    await s.advance(500);
    await s.event('ptt.up');
    assert.ok(!s.ops().includes('mic.stop') && !s.posts.some(([p]) => p === 'POST /say'), code);
    await s.advance(1000);
    assert.deepEqual(s.last(), { phase: 'idle' }, code);
  }
  const denied = setup({ helper: { 'mic.start': err('permission_denied') } });
  await denied.up();
  await denied.event('ptt.down');
  assert.deepEqual(denied.last(), { phase: 'error', error: 'mic_denied' });
  assert.deepEqual(denied.hints.at(-1), { kind: 'micDenied' });
  await denied.event('ptt.up');
  await denied.advance(1500);
  assert.deepEqual(denied.last(), { phase: 'idle' });
  assert.ok(!denied.posts.some(([p]) => p === 'POST /say'));
});

test('a denied microphone shows mic_denied until the release, then 1.5 s more; voice is denied', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ microphone: 'denied' }) } });
  await s.up();
  assert.equal(s.ptt.voice, 'denied', 'read once the key is registered');
  await s.event('ptt.down');
  assert.ok(!s.ops().includes('mic.start'));
  assert.deepEqual(s.stops, [undefined, 7], 'still a barge-in');
  assert.deepEqual(s.last(), { phase: 'error', error: 'mic_denied' });
  assert.equal(s.ptt.voice, 'denied');
  assert.ok(s.logs.includes('VOICE mic_denied'));
  await s.advance(3000);
  assert.deepEqual(s.last(), { phase: 'error', error: 'mic_denied' });
  await s.event('ptt.up');
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('an undecided microphone is asked for; granted tells to hold again, refused shows mic_denied; both go after 1.5 s', async () => {
  for (const [state, shown] of [['granted', { phase: 'error', error: HINT.micAllowed }], ['denied', { phase: 'error', error: 'mic_denied' }]] as const) {
    const s = setup({ helper: { 'permissions.status': ok({ microphone: 'notDetermined' }), 'permissions.request': ok({ state }) } });
    await s.up();
    await s.event('ptt.down');
    assert.deepEqual(s.requests.find(([op]) => op === 'permissions.request')![1], { kind: 'microphone' });
    assert.ok(!s.ops().includes('mic.start'), 'the press that asked records nothing');
    assert.deepEqual(s.last(), shown);
    await s.event('ptt.up');
    await s.advance(1500);
    assert.deepEqual(s.last(), { phase: 'idle' }, state);
  }
});

test('without the helper a press barges in, logs and says the voice input did not start', async () => {
  const s = setup({ helper: { 'permissions.status': err('helper_exited') } });
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual(s.stops, [undefined, 7]);
  assert.ok(s.logs.includes('VOICE failed permissions.status helper_exited'));
  assert.deepEqual(s.last(), { phase: 'error', error: '语音输入未能启动' });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('a helper that exits while recording ends the hold as a recognition error: nothing sent', async () => {
  const s = setup({ helper: { 'mic.stop': err('helper_exited') } });
  await s.up();
  await s.event('ptt.down');
  await s.advance(800);
  s.ptt.helper(false);
  await s.settle(20);
  assert.ok(s.ops().includes('mic.stop'));
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: '语音识别出错，消息未发送' });
});

test('a helper that exits while 说话 records without a registered hot key ends the hold the same way', async () => {
  const s = setup({ helper: { 'ptt.register': err('hotkey_in_use'), 'mic.stop': err('helper_exited') } });
  await s.up();
  assert.equal(s.ptt.failedHotkey, 'control+option+space');
  s.ptt.talk('start');
  await s.advance(800);
  assert.equal(s.ptt.held, true);
  s.ptt.helper(false);
  await s.settle(20);
  assert.equal(s.ptt.held, false);
  assert.ok(s.ops().includes('mic.stop'));
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'error', error: '语音识别出错，消息未发送' });
});

test('held (the sampler\'s user_speaking) is true from ptt.down to ptt.up and false once the helper goes', async () => {
  const s = setup();
  await s.up();
  assert.equal(s.ptt.held, false);
  await s.event('ptt.down');
  await s.advance(800);
  assert.equal(s.ptt.held, true);
  await s.event('ptt.up');
  assert.equal(s.ptt.held, false);
  await s.event('ptt.down');
  assert.equal(s.ptt.held, true);
  s.ptt.helper(false);
  assert.equal(s.ptt.held, false);
});

test('agentd unreachable shows 没发出去; a refusal shows its sentence', async () => {
  const down = setup({ agentd: { 'POST /say': 'down' } });
  await down.up();
  await down.hold(800);
  assert.deepEqual(down.last(), { phase: 'error', error: HINT.notSent });
  const refused = setup({ agentd: { 'POST /say': { status: 409, body: { error: 'switching' } } } });
  await refused.up();
  await refused.hold(800);
  assert.deepEqual(refused.last(), { phase: 'error', error: '正在切换角色，消息未发送' });
  const command = setup({ agentd: { 'POST /say': { status: 200, body: { command: 'stop' } } } });
  await command.up();
  await command.hold(800);
  assert.equal(command.last()?.phase, 'sent');
});

test('a new press while /say is on its way owns the hint', async () => {
  const said = later<{ status: number; body: unknown }>();
  const s = setup({ agentd: { 'POST /say': () => said.promise } });
  await s.up();
  await s.hold(800);
  await s.event('ptt.down');
  said.resolve({ status: 202, body: { line_id: 'l1' } });
  await s.settle(20);
  assert.deepEqual(s.last(), { phase: 'listening', partial: '' });
});

test('/say carries an Idempotency-Key, and a dropped connection is sent once more with the same key', async () => {
  let tries = 0;
  const s = setup({ agentd: { 'POST /say': () => {
    tries += 1;
    if (tries === 1) throw new Error('socket hang up');
    return { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } };
  } } });
  await s.up();
  await s.hold(800);
  const says = s.posts.flatMap(([p], i) => (p === 'POST /say' ? [s.headers[i]!] : []));
  assert.equal(says.length, 2);
  assert.match(says[0]!['Idempotency-Key']!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(says[1]!['Idempotency-Key'], says[0]!['Idempotency-Key']);
  assert.equal(s.last()?.phase, 'sent');
  await s.hold(800);
  const next = s.posts.flatMap(([p], i) => (p === 'POST /say' ? [s.headers[i]!['Idempotency-Key']] : []));
  assert.equal(next.length, 3);
  assert.notEqual(next[2], next[0], 'a new say, a new key');
});

test('a line /say took marks ui.submitted and ui.ack', async () => {
  const marks: string[] = [];
  const s = setup({ marks: new TurnMarks((kind, trace, turn, generation) => marks.push(`${kind} ${trace} ${turn} ${generation}`)) });
  await s.up();
  await s.hold(800);
  assert.deepEqual(marks, ['ui.submitted t1 l1 8', 'ui.ack t1 l1 8']);
});

test('local transcription starts with the microphone grant alone', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ microphone: 'granted', speech: 'notDetermined' }) } });
  await s.up();
  await s.event('ptt.down');
  assert.ok(s.ops().includes('mic.start'));
  assert.ok(!s.ops().includes('permissions.request'));
});

test('a speech grant the helper cannot ask for, or does not report, records at once', async () => {
  const s = setup({ helper: { 'permissions.status': ok({ microphone: 'granted', speech: 'notApplicable' }) } });
  await s.up();
  await s.event('ptt.down');
  assert.ok(s.ops().includes('mic.start') && !s.ops().includes('permissions.request'));
});

const MISSING = ok({ state: 'missing', bytes: 239_549_735, source: 'huggingface.co' });
const ASK: VoiceHint = { kind: 'downloadAsk', bytes: 239_549_735, source: 'huggingface.co' };

test('a missing model asks before it downloads: no mic.start, and the ask stays past the release until the user acts', async () => {
  const s = setup({ helper: { 'speech.model': MISSING } });
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual(s.requests.find(([op]) => op === 'speech.model'), ['speech.model', { locale: 'zh-CN' }]);
  assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('speech.fetch'));
  assert.deepEqual(s.hints.at(-1), ASK);
  await s.advance(800);
  await s.event('ptt.up');
  await s.advance(60_000);
  assert.deepEqual(s.hints.at(-1), ASK, 'neither the release nor time takes the ask away');
  assert.ok(!s.ops().includes('mic.stop') && !s.posts.some(([p]) => p === 'POST /say'));
  // 以后再说 leaves the model missing: the next press asks again.
  await s.hold(800);
  assert.equal(s.ops().filter((op) => op === 'speech.model').length, 2);
  assert.deepEqual(s.hints.at(-1), ASK);
});

test('说话 on the hover buttons, the guide\'s try, asks the same way when the model is missing', async () => {
  const s = setup({ helper: { 'speech.model': MISSING } });
  await s.up();
  s.ptt.talk('start');
  await s.settle(20);
  s.ptt.talk('stop');
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start'));
  assert.deepEqual(s.hints.at(-1), ASK);
});

test('下载 fetches the model with the download hint in MB; done says so for 1.5 s, and the next press records without asking', async () => {
  const fetched = later<HelperAnswer>();
  const s = setup({ helper: { 'speech.model': MISSING, 'speech.fetch': () => fetched.promise } });
  await s.up();
  await s.hold(800);
  s.ptt.download();
  await s.settle(20);
  const fetch = s.requests.find(([op]) => op === 'speech.fetch')!;
  assert.deepEqual(fetch[1], { session: fetch[1].session, locale: 'zh-CN' });
  assert.deepEqual(s.hints.at(-1), { kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: 239.549735 });
  const session = fetch[1].session;
  await s.event('speech.download', { session, fraction: 0.25, completed: 59_887_434, total: 239_549_735 });
  await s.event('speech.download', { session: 'other', fraction: 0.9, completed: 1, total: 2 });
  assert.deepEqual(s.hints.at(-1), { kind: 'downloading', fraction: 0.25, receivedMB: 59.887434, totalMB: 239.549735 });
  assert.equal(s.logs.filter((l) => l === 'VOICE asset_download').length, 1);
  // A press while it downloads records nothing and keeps the download hint.
  await s.hold(800);
  assert.ok(!s.ops().includes('mic.start'));
  assert.equal(s.hints.at(-1)?.kind, 'downloading');
  s.ptt.download();
  await s.settle(20);
  assert.equal(s.ops().filter((op) => op === 'speech.fetch').length, 1, 'one download at a time');
  fetched.resolve(ok({ session }));
  await s.settle(20);
  assert.deepEqual(s.hints.at(-1), { kind: 'downloaded' });
  assert.ok(s.logs.includes('VOICE model_fetched'), s.logs.join('\n'));
  await s.advance(1500);
  assert.equal(s.hints.at(-1), null);
  const asked = s.ops().filter((op) => op === 'speech.model').length;
  await s.hold(800);
  assert.equal(s.ops().filter((op) => op === 'speech.model').length, asked, 'ready now, so not read again');
  assert.ok(s.ops().includes('mic.start') && s.posts.some(([p]) => p === 'POST /say'));
});

test('a download that fails says why and stays; 重试 fetches again', async () => {
  let fetches = 0;
  const s = setup({ helper: { 'speech.model': MISSING,
    'speech.fetch': (p) => (++fetches === 1 ? err('download_failed') : ok({ session: p.session })) } });
  await s.up();
  await s.hold(800);
  s.ptt.download();
  await s.settle(20);
  assert.deepEqual(s.hints.at(-1), { kind: 'downloadFailed', reason: '语音识别模型下载未完成，请检查网络后重试' });
  assert.ok(s.logs.includes('VOICE failed speech.fetch download_failed'), s.logs.join('\n'));
  await s.advance(60_000);
  assert.equal(s.hints.at(-1)?.kind, 'downloadFailed');
  s.ptt.download();
  await s.settle(20);
  assert.equal(fetches, 2);
  assert.deepEqual(s.hints.at(-1), { kind: 'downloaded' });
});

test('voice turned off takes the download ask or its failure away, and its 下载 fetches nothing', async () => {
  for (const off of ['agentd', 'helper'] as const) {
    const s = setup({ helper: { 'speech.model': MISSING, 'speech.fetch': err('download_failed') } });
    await s.up();
    await s.hold(800);
    assert.deepEqual(s.hints.at(-1), ASK);
    if (off === 'helper') {
      s.ptt.download();
      await s.settle(20);
      assert.equal(s.hints.at(-1)?.kind, 'downloadFailed');
    }
    if (off === 'agentd') s.ptt.agentd(false);
    else s.ptt.helper(false);
    await s.settle(20);
    assert.equal(s.hints.at(-1), null, off);
    const fetches = s.ops().filter((op) => op === 'speech.fetch').length;
    s.ptt.download();
    await s.settle(20);
    assert.equal(s.ops().filter((op) => op === 'speech.fetch').length, fetches, off);
    assert.equal(s.hints.at(-1), null, off);
  }
});

test('voice turned off during the download cancels it: neither its progress nor its answer shows a card', async () => {
  for (const off of ['agentd', 'helper'] as const) {
    const fetched = later<HelperAnswer>();
    const s = setup({ helper: { 'speech.model': MISSING, 'speech.fetch': () => fetched.promise } });
    await s.up();
    await s.hold(800);
    s.ptt.download();
    await s.settle(20);
    const session = s.requests.find(([op]) => op === 'speech.fetch')![1].session;
    assert.equal(s.hints.at(-1)?.kind, 'downloading');
    if (off === 'agentd') s.ptt.agentd(false);
    else s.ptt.helper(false);
    await s.settle(20);
    assert.equal(s.signals.get('speech.fetch')?.aborted, true, off);
    assert.equal(s.hints.at(-1), null, off);
    await s.event('speech.download', { session, fraction: 0.5, completed: 1, total: 2 });
    assert.equal(s.hints.at(-1), null, off);
    fetched.resolve(err('cancelled'));
    await s.settle(20);
    assert.equal(s.hints.at(-1), null, off);
  }
});

test('a ready model records as before; speech.model is read once per helper run', async () => {
  const s = setup();
  await s.up();
  await s.hold(800);
  await s.hold(800);
  assert.deepEqual(s.ops().filter((op) => op === 'speech.model' || op === 'mic.start'), ['speech.model', 'mic.start', 'mic.start']);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 2);
  s.ptt.helper(false);
  s.ptt.helper(true);
  await s.settle(20);
  await s.hold(800);
  assert.equal(s.ops().filter((op) => op === 'speech.model').length, 2, 'a new helper run reads it again');
});

test('model_missing from mic.start (the model went meanwhile) shows the same ask', async () => {
  let reads = 0;
  const s = setup({ helper: { 'speech.model': () => (++reads === 1 ? ok({ state: 'ready', bytes: null, source: 'huggingface.co' }) : MISSING),
    'mic.start': err('model_missing') } });
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual(s.ops().filter((op) => op === 'speech.model' || op === 'mic.start'), ['speech.model', 'mic.start', 'speech.model']);
  assert.deepEqual(s.hints.at(-1), ASK);
  assert.ok(s.logs.includes('VOICE failed mic.start model_missing'), s.logs.join('\n'));
});

test('a locale without a model says so for 1.5 s and records nothing; a failed read says the voice input did not start', async () => {
  for (const [answer, shown] of [[ok({ state: 'unsupported', bytes: null, source: 'apple' }), '当前语言不支持语音识别'],
    [err('internal'), HINT.notStarted]] as const) {
    const s = setup({ helper: { 'speech.model': answer } });
    await s.up();
    await s.event('ptt.down');
    assert.ok(!s.ops().includes('mic.start'));
    assert.deepEqual(s.last(), { phase: 'error', error: shown });
    await s.event('ptt.up');
    await s.advance(1500);
    assert.deepEqual(s.last(), { phase: 'idle' });
  }
});

test('a key typed in right Option\'s window is Option typing: nothing starts and its release shows nothing', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  await s.event('ptt.down');
  await s.advance(100);
  await s.event('ptt.typed');
  await s.advance(200);
  await s.event('ptt.up');
  assert.deepEqual(s.ops(), ['ptt.register', 'permissions.status'], 'nothing after registering');
  assert.deepEqual(s.stops, [], 'no barge-in');
  assert.deepEqual(s.hints, []);
  await s.event('ptt.down');
  await s.advance(150);
  assert.ok(s.ops().includes('mic.start'), 'the next press is push-to-talk again');
});

test('a key typed while right Option records drops the recording and its hint at once', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  await s.event('ptt.down');
  await s.advance(150);
  await s.event('ptt.typed');
  await s.advance(800);
  await s.event('ptt.up');
  assert.ok(s.ops().includes('mic.stop'));
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.deepEqual(s.last(), { phase: 'idle' });
  assert.ok(s.logs.includes('VOICE discarded'));
  await s.event('ptt.down');
  await s.advance(950);
  await s.event('ptt.up');
  assert.ok(s.posts.some(([p]) => p === 'POST /say'), 'the next hold without typing is sent');
});

test('right Ctrl alone on Windows is right Option\'s like: it waits out the window, and a key typed in it is a shortcut', async () => {
  const s = setup({ name: 'right_control', platform: 'windows' });
  await s.up();
  await s.event('ptt.down');
  await s.advance(100);
  await s.event('ptt.typed');
  await s.advance(200);
  await s.event('ptt.up');
  assert.deepEqual(s.ops(), ['ptt.register', 'permissions.status'], 'nothing after registering');
  await s.event('ptt.down');
  await s.advance(149);
  assert.ok(!s.ops().includes('mic.start'));
  await s.advance(1);
  assert.ok(s.ops().includes('mic.start'));
  await s.event('ptt.typed');
  await s.advance(800);
  await s.event('ptt.up');
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  assert.ok(s.logs.includes('VOICE discarded'));
});

test('right_control is no hot key on macOS, whose helper does not know it', () => {
  const s = setup({ name: 'right_control' });
  assert.equal(s.ptt.voice, 'off');
  assert.ok(s.logs.includes('VOICE bad_hotkey right_control'));
});

test('ptt.typed counts for right Option only: a hot key with a key of its own is sent', async () => {
  const s = setup();
  await s.up();
  await s.event('ptt.down');
  await s.event('ptt.typed');
  await s.advance(800);
  await s.event('ptt.up');
  assert.ok(s.posts.some(([p]) => p === 'POST /say'));
});

test('voice off or agentd gone ends a 按一下说话 or 说话 recording and drops it, with or without a hold key: nothing sent, Esc given back', async () => {
  for (const [start, hold] of [['tap', false], ['talk', false], ['tap', true], ['talk', true]] as const) {
    const s = setup();
    const name = `${start}${hold ? ' with a hold key' : ''}`;
    await s.up();
    if (!hold) s.ptt.hotkeySaved('');
    await s.settle(20);
    if (start === 'tap') s.ptt.tap();
    else s.ptt.talk('start');
    await s.advance(900);
    assert.ok(s.ops().includes('mic.start'), name);
    s.ptt.agentd(false);
    await s.settle(20);
    assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p.discard), [true], name);
    assert.ok(!s.posts.some(([p]) => p === 'POST /say'), name);
    assert.deepEqual(s.last(), { phase: 'idle' }, name);
    assert.deepEqual(s.escape.calls, start === 'tap' ? ['hold', 'release'] : [], name);
    assert.equal(s.ptt.held, false, name);
  }
  // Before the microphone opened, it opens none.
  const locale = later<string>();
  const before = setup({ locale: () => locale.promise });
  await before.up();
  before.ptt.hotkeySaved('');
  before.ptt.tap();
  await before.settle(20);
  before.ptt.agentd(false);
  locale.resolve('zh-CN');
  await before.settle(20);
  assert.ok(!before.ops().includes('mic.start'));
  assert.deepEqual([before.last(), before.escape.calls], [{ phase: 'idle' }, ['hold', 'release']]);
  // The next recording is sent as before.
  before.ptt.agentd(true);
  before.ptt.talk('start');
  await before.advance(900);
  before.ptt.talk('stop');
  await before.settle(20);
  assert.ok(before.posts.some(([p]) => p === 'POST /say'));
});

test('repeated push-to-talk presses skip redundant permission, locale and model round-trips; permission errors and locale refreshes invalidate caches', async () => {
  let localeReads = 0;
  let currentLocale = 'zh-CN';
  let micStartResult: HelperAnswer | null = null;
  let micGrant: 'granted' | 'denied' = 'granted';
  const s = setup({
    locale: async () => {
      localeReads += 1;
      return currentLocale;
    },
    helper: {
      'permissions.status': () => ok({ microphone: micGrant }),
      'mic.start': (p) => micStartResult ?? ok({ session: p.session, locale: p.locale, sample_rate: 48000 }),
    },
  });
  await s.up();
  assert.equal(s.ops().filter((op) => op === 'permissions.status').length, 1, 'checked once on register');
  assert.equal(localeReads, 0);

  // First press: reuses granted mic permission, reads locale and speech.model once.
  await s.hold(600);
  assert.equal(s.ops().filter((op) => op === 'permissions.status').length, 1, 'no extra permissions.status on press 1');
  assert.equal(localeReads, 1, 'locale read once on press 1');
  assert.equal(s.ops().filter((op) => op === 'speech.model').length, 1);
  assert.equal(s.ops().filter((op) => op === 'mic.start').length, 1);

  // Subsequent presses: zero extra permissions.status, locale, or speech.model round-trips.
  await s.hold(600);
  await s.hold(600);
  assert.equal(s.ops().filter((op) => op === 'permissions.status').length, 1, 'still zero redundant permissions.status');
  assert.equal(localeReads, 1, 'still zero redundant locale reads');
  assert.equal(s.ops().filter((op) => op === 'speech.model').length, 1, 'still zero redundant speech.model reads');
  assert.equal(s.ops().filter((op) => op === 'mic.start').length, 3);

  // Async locale refresh updates cached locale ahead of the next press.
  currentLocale = 'ja-JP';
  s.ptt.refreshLocale();
  await s.settle(20);
  assert.equal(localeReads, 2);
  await s.hold(600);
  assert.equal(localeReads, 2, 'next press uses the asynchronously refreshed locale with zero extra read');
  assert.equal(s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].locale, 'ja-JP');

  // An explicit permission_denied from mic.start invalidates the cached grant so the next press re-checks permissions.status.
  micStartResult = err('permission_denied');
  await s.hold(600);
  assert.equal(s.ptt.voice, 'denied');
  micStartResult = null;
  micGrant = 'granted';
  await s.hold(600);
  assert.equal(s.ops().filter((op) => op === 'permissions.status').length, 2, 're-checked after permission_denied');
  assert.equal(s.ptt.voice, 'on');
  assert.equal(s.ops().filter((op) => op === 'mic.start').length, 6);
});

test('first non-empty speech.partial triggers POST /chat/prewarm once per utterance with cooldown and restart reset', async () => {
  const s = setup();
  const prewarms = () => s.posts.filter(([p]) => p === 'POST /chat/prewarm');
  await s.up();

  // First press: blank partials and other sessions do not prewarm; repeated non-empty partials fire once.
  await s.event('ptt.down');
  const firstSession = s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  assert.equal(prewarms().length, 0, 'not before speech starts');
  await s.event('speech.partial', { session: firstSession, text: '   \n ' });
  await s.event('speech.partial', { session: 'other', text: '别人' });
  assert.equal(prewarms().length, 0);
  await s.event('speech.partial', { session: firstSession, text: '你好' });
  await s.event('speech.partial', { session: firstSession, text: '你好世界' });
  assert.equal(prewarms().length, 1);
  assert.deepEqual(prewarms()[0], ['POST /chat/prewarm', {}]);
  await s.advance(500);
  await s.event('ptt.up');

  // Second press within cooldown does not spam /chat/prewarm.
  await s.advance(PREWARM_COOLDOWN_MS - 1000);
  await s.event('ptt.down');
  const secondSession = s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await s.event('speech.partial', { session: secondSession, text: '再说一句' });
  assert.equal(prewarms().length, 1, 'throttled within cooldown');
  await s.advance(500);
  await s.event('ptt.up');

  // Press once cooldown elapses fires prewarm again.
  await s.advance(1000);
  await s.event('ptt.down');
  const thirdSession = s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await s.event('speech.partial', { session: thirdSession, text: '又过了很久' });
  assert.equal(prewarms().length, 2, 'fires again after cooldown');
  await s.advance(500);
  await s.event('ptt.up');

  // Restarting agentd clears the cooldown so the next utterance prewarms immediately.
  s.ptt.agentd(false);
  s.ptt.agentd(true);
  await s.settle(20);
  await s.event('ptt.down');
  const fourthSession = s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await s.event('speech.partial', { session: fourthSession, text: '重启后第一句' });
  assert.equal(prewarms().length, 3);
  await s.advance(500);
  await s.event('ptt.up');
});

test('custom prewarm port and failing prewarms never block recording or submit and swallow errors silently', async () => {
  // Pending custom prewarm never blocks /say submit and bypasses POST /chat/prewarm.
  let calls = 0;
  const never = later<void>();
  const custom = setup({ prewarm: () => { calls += 1; return never.promise; } });
  await custom.up();
  await custom.event('ptt.down');
  const s1 = custom.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await custom.event('speech.partial', { session: s1, text: '开始说' });
  await custom.event('speech.partial', { session: s1, text: '开始说了' });
  assert.equal(calls, 1);
  assert.equal(custom.posts.filter(([p]) => p === 'POST /chat/prewarm').length, 0);
  await custom.advance(600);
  await custom.event('ptt.up');
  assert.equal(custom.posts.filter(([p]) => p === 'POST /say').length, 1, 'submit does not wait for prewarm');
  assert.equal(custom.last()?.phase, 'sent');

  // Synchronous throw and async rejection are both swallowed silently.
  for (const mode of ['sync', 'async', 'down'] as const) {
    const s = setup(mode === 'down'
      ? { agentd: { 'POST /chat/prewarm': 'down' } }
      : { prewarm: () => {
        if (mode === 'sync') throw new Error('boom');
        return Promise.reject(new Error('async boom'));
      } });
    await s.up();
    await s.event('ptt.down');
    const sid = s.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
    await s.event('speech.partial', { session: sid, text: '测试' });
    await s.advance(600);
    await s.event('ptt.up');
    assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1, mode);
    assert.equal(s.last()?.phase, 'sent', mode);
  }

  // Option-typing while held suppresses prewarm.
  const typed = setup({ name: 'right_option' });
  await typed.up();
  await typed.event('ptt.down');
  await typed.advance(150);
  await typed.event('ptt.typed');
  const sid = typed.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await typed.event('speech.partial', { session: sid, text: '误触' });
  assert.equal(typed.posts.filter(([p]) => p === 'POST /chat/prewarm').length, 0);
  await typed.advance(400);
  await typed.event('ptt.up');
});
