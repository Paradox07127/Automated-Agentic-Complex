// 按住说话 (src/common/push-to-talk.ts), on a fake clock, a fake platform helper
// and a fake agentd. Nothing here reaches a microphone, a hot key or a permission prompt.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { accelerator, GlobalHotkeys, HOTKEY_IDS } from '../src/common/desktop-hotkey.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { current, hotkeyCaps, snapshot, webHotkey } from '../src/common/settings.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { unregisteredHotkeys } from '../src/main/hotkeys/shell.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { saveSettings, settingsOps } from '../src/main/ops/settings.ts';
import { END_SILENCE_MS, NO_SPEECH_MS, PushToTalk, replyLocale, type VoiceHint, type SharedVoicePress } from '../src/common/push-to-talk.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { i18n } from '../src/common/i18n.ts';
import { TurnMarks } from '../src/common/turn-marks.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });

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

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);
type AgentdAnswer = { status: number; body: unknown } | 'down' | (() => Promise<{ status: number; body: unknown }>)
  | (() => { status: number; body: unknown });

/** A promise settled from outside, for an answer that comes later. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { onDockEnd?: () => void; onAvailability?: () => void; sharedVoice?: () => SharedVoicePress | null; name?: string; helper?: Record<string, Answer>; ops?: string[]; agentd?: Record<string, AgentdAnswer>;
  marks?: TurnMarks; locale?: () => Promise<string>; platform?: 'mac' | 'windows'; micDevice?: () => string;
  frontWindow?: () => Promise<{ windowId: number; pid: number } | null>; savedHotkey?: () => unknown } = {}) {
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
  /** Each notification posted, as title and body. */
  const notices: [string, string][] = [];
  /** Each `refused` port call: the key kept, or null. */
  const refusals: (string | null)[] = [];
  /** Each `refused` port call's helper error code. */
  const refusalCodes: string[] = [];
  /** Esc's holds and releases, and the press of the one held. */
  const escape = { calls: [] as string[], pressed: null as (() => void) | null };
  /** The sessions mic.start opened and no mic.stop asked to close. */
  const micOpen = new Set<string>();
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
        if (op === 'mic.stop') micOpen.delete(params.session as string);
        const answer = typeof a === 'function' ? await a(params) : a;
        if (op === 'mic.start' && answer.ok) micOpen.add(params.session as string);
        return answer;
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
    notify: (title, body) => notices.push([title, body]),
    refused: (kept, code) => {
      refusals.push(kept);
      refusalCodes.push(code);
    },
    savedHotkey: o.savedHotkey ?? (() => null),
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
    platform: o.platform ?? 'mac',
    ...(o.micDevice && { micDevice: o.micDevice }),
    sharedVoice: o.sharedVoice, onDockEnd: o.onDockEnd, onAvailability: o.onAvailability,
    ...(o.frontWindow && { frontWindow: o.frontWindow }),
  });
  const s = {
    ptt, requests, signals, posts, headers, stops, hints, logs, notices, refusals, refusalCodes, settle, escape, micOpen,
    ops: () => requests.map(([op]) => op),
    /** While no surface shows the recording hint, the microphone is closed. */
    closedUnlessShown(at = '') {
      if (pushToTalkState(hints.at(-1) ?? null)?.phase !== 'listening') assert.deepEqual([...micOpen], [], `${at}: a microphone open with no recording shown`);
    },
    /** The hints so far as phases; a download has none. */
    states: () => hints.map(pushToTalkState),
    last: () => pushToTalkState(hints.at(-1) ?? null),
    async advance(ms: number) {
      // Work already queued runs before time passes.
      await settle(1);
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

test('replyLocale under 跟随对话 records in the language agentd pinned from the chat, not the display language', async () => {
  // /state reply_language is the pinned language under auto: the chat turned to Japanese on a Chinese display.
  const locale = await replyLocale(async (method, path) => (`${method} ${path}` === 'GET /state'
    ? { status: 200, body: { reply_language: 'ja' } }
    : { status: 200, body: { reply_language: 'auto' } }), 'zh-Hans');
  assert.equal(locale, 'ja-JP');
});

test('a hold after the chat turned to English records in English, with no settings change in between', async () => {
  let pinned = 'zh-CN';
  const s = setup({ name: 'right_option', locale: async () => pinned });
  await s.up();
  await s.hold(500);
  pinned = 'en-US';
  await s.hold(500);
  const locales = s.requests.filter(([op]) => op === 'mic.start').map(([, p]) => p.locale);
  assert.deepEqual(locales, ['zh-CN', 'en-US']);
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
  assert.deepEqual(s.last(), { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.tooShort') });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
});

test('a release while speech.model is read opens no microphone and shows 按住不到 0.3 秒 like a quick tap', async () => {
  const model = later<FakeAnswer>();
  const s = setup({ helper: { 'speech.model': () => model.promise } });
  await s.up();
  await s.hold(500);
  model.resolve(ok({ state: 'ready', bytes: null, source: 'apple' }));
  await s.settle(20);
  assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('mic.stop'), s.ops().join(' '));
  assert.deepEqual(s.last(), { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.tooShort') });
  await s.advance(1500);
  assert.deepEqual(s.last(), { phase: 'idle' });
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

test('voice shows off while agentd does not run with voice (plug-in off, switching, stopped), though the helper could record', async () => {
  const s = setup();
  s.ptt.helper(true);
  await s.settle(20);
  assert.equal(s.ptt.voice, 'off', 'helper capable, agentd not yet running');
  s.ptt.agentd(true);
  await s.settle(20);
  assert.equal(s.ptt.voice, 'on');
  s.ptt.agentd(false);
  await s.settle(20);
  assert.equal(s.ptt.voice, 'off', 'agentd runs without the voice plug-in, or the character switches');
});

test('a saved name replaces the key; an empty one turns push-to-talk off; one that is no hot key keeps the current key', async () => {
  const s = setup();
  const keys = () => s.requests.filter(([op]) => op.startsWith('ptt.'));
  await s.up();
  s.ptt.hotkeySaved('right_option');
  await s.settle(20);
  assert.deepEqual(keys().slice(1), [['ptt.register', { combo: 'right_option' }]], 'the helper swaps the key only once the new one registers');
  assert.deepEqual([s.notices, s.refusals], [[], []], 'a key that registers keeps its saved name and posts nothing');
  s.ptt.hotkeySaved('hyper+k');
  await s.settle(20);
  assert.equal(keys().length, 2);
  assert.ok(s.logs.includes('VOICE bad_hotkey hyper+k'));
  s.ptt.hotkeySaved('');
  await s.settle(20);
  assert.deepEqual(keys().at(-1), ['ptt.unregister', {}]);
  assert.equal(s.ptt.voice, 'on', '说话 records without a key');
  assert.ok(s.logs.includes('VOICE hotkey cleared'));
  s.ptt.hotkeySaved('control+option+v');
  await s.settle(20);
  assert.deepEqual(keys().at(-1), ['ptt.register', { combo: 'control+option+v' }]);
});

test('a saved name another program holds keeps the old key recording, says so once, and voice stays on once no key is left', async () => {
  let refuse = false;
  const s = setup({ savedHotkey: () => 'control+option+k', helper: { 'ptt.register': () => (refuse ? err('hotkey_taken') : ok({ registered: true })) } });
  await s.up();
  refuse = true;
  s.ptt.hotkeySaved('control+option+k');
  await s.settle(20);
  assert.deepEqual(s.ops().filter((op) => op.startsWith('ptt.')), ['ptt.register', 'ptt.register'], 'no ptt.unregister of the old key');
  assert.equal(s.ptt.failedHotkey, 'control+option+k');
  assert.deepEqual(s.notices, [[i18n.t('appCommon:hotkey.voiceTitle'), '快捷键「⌃⌥K」未能注册，可能已被其他应用占用；仍在使用「⌃⌥Space」']]);
  assert.deepEqual(s.refusals, ['control+option+space'], 'config.json goes back to the key still held');
  assert.equal(s.ptt.voice, 'on');
  // Another sync keeps the old key; its press goes on through it, and no second notification comes.
  await s.event('ptt.down');
  s.ptt.agentd(true);
  await s.advance(900);
  await s.event('ptt.up');
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  assert.equal(s.ops().filter((op) => op === 'ptt.register').length, 2, 'the refused name is not tried again');
  assert.equal(s.notices.length, 1);
  s.ptt.helper(false);
  s.ptt.helper(true);
  await s.settle(20);
  assert.equal(s.ptt.failedHotkey, 'control+option+space', 'the restarted helper holds no key');
  assert.equal(s.ptt.voice, 'on', 'the page\'s microphone needs no key');
});

test('a key refused with none kept from before is still reported, and the page\'s microphone records and sends without it', async () => {
  const s = setup({ name: 'right_option', savedHotkey: () => 'right_option', helper: { 'ptt.register': err('permission_denied') } });
  await s.up();
  assert.equal(s.ptt.failedHotkey, 'right_option');
  assert.ok(s.refusalCodes.includes('permission_denied'));
  assert.equal(s.ptt.voice, 'on');
  void s.ptt.talk('start');
  await s.advance(900);
  assert.ok(s.ops().includes('mic.start'));
  void s.ptt.talk('stop');
  await s.advance(900);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
});

test('a refused key leaves config.json alone once it names another key; the key still held stays in use', async () => {
  let saved: unknown = 'control+option+k';
  const s = setup({ savedHotkey: () => saved, helper: { 'ptt.register': (p) => (p.combo === 'control+option+k' ? err('hotkey_taken') : ok({ registered: true })) } });
  await s.up();
  s.ptt.hotkeySaved('control+option+k');
  await s.settle(20);
  assert.deepEqual(s.refusals, ['control+option+space'], 'config.json still names the refused key: it goes back');
  // Edited elsewhere while the helper answers; unreadable reads as not the refused key.
  for (const other of ['control+option+j', undefined]) {
    saved = other;
    s.refusals.length = 0;
    s.ptt.hotkeySaved('control+option+k');
    await s.settle(20);
    assert.deepEqual(s.refusals, [null], `config.json ${String(other)}`);
  }
  assert.equal(s.ptt.voice, 'on');
});

test('a key the helper refuses for want of a grant says so on its settings row with the way to grant it; another refusal keeps the old words; an unanswered register says it is unconfirmed; a later register clears them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptt-grant-')), path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ voice_hotkey: 'right_option' }));
  let answer = err('permission_denied');
  const s = setup({ name: 'right_option', savedHotkey: () => 'right_option', helper: { 'ptt.register': () => answer } });
  // As index.ts wires them.
  const ctx = { surface: 'main', app: { version: '0.0.0', os: 'test' }, config: { path, supportDir: dir, devResources: null }, agentd: null,
    loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {}, platform: 'mac',
    unregisteredHotkeys: () => unregisteredHotkeys(null, null, s.ptt.failedHotkey),
    hotkeyRefusalCodes: () => (s.ptt.failedCode ? { voice_hotkey: s.ptt.failedCode } : {}) } as unknown as OpsContext;
  const ops = new Map(Object.entries(settingsOps(ctx)));
  const read = async () => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'settings.read', args: [] }, ops, new PageSession(() => {}));
    assert.ok(reply.ok);
    const { statuses, statusActions } = reply.value as { statuses: Record<string, string>; statusActions?: Record<string, string[]> };
    return { status: statuses.hk_ptt, actions: statusActions };
  };
  const restartHelper = async () => {
    s.ptt.helper(false);
    s.ptt.helper(true);
    await s.settle(20);
  };
  try {
    await s.up();
    assert.ok(s.refusalCodes.length > 0 && s.refusalCodes.every((code) => code === 'permission_denied'), s.refusalCodes.join());
    assert.deepEqual(await read(), { status: i18n.t('settingsItems:messages.hotkeyNeedsPermission', { keys: '右⌥' }),
      actions: { hk_ptt: ['open_permissions'] } });
    answer = err('hotkey_taken');
    await restartHelper();
    assert.deepEqual(await read(), { status: i18n.t('settingsItems:messages.unregisteredHotkey', { keys: '右⌥' }), actions: undefined });
    answer = err('permission_denied');
    await restartHelper();
    assert.deepEqual((await read()).actions, { hk_ptt: ['open_permissions'] });
    // A reply that does not say whether the key took is not told as taken by another app.
    answer = err('helper_timeout');
    await restartHelper();
    assert.deepEqual(await read(), { status: i18n.t('appCommon:hotkey.pending', { keys: '右⌥' }), actions: undefined });
    // The grant given and the helper started again.
    answer = ok({ registered: true });
    await restartHelper();
    assert.equal(s.ptt.failedCode, null);
    assert.deepEqual(await read(), { status: undefined, actions: undefined });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // A refused name saved over a key still held says the same, for the refused name.
  const kept = snapshot({ voice_hotkey: 'control+option+space' }, null, false, 'mac', { voice_hotkey: 'right_option' }, true, 'stable',
    { voice_hotkey: 'permission_denied' });
  assert.deepEqual([(kept.statuses as Record<string, string>).hk_ptt, kept.statusActions],
    [i18n.t('settingsItems:messages.hotkeyNeedsPermission', { keys: '右⌥' }), { hk_ptt: ['open_permissions'] }]);
});

/** mulberry32: one seed, one sequence. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('after any run of hot key saves and helper or agentd restarts, the key that runs is the one saved; else the page and the notice name what runs (16 seeds × 20 steps)', async () => {
  const A = 'control+option+space', B = 'control+option+k', C = 'control+option+j', QUICK = HOTKEY_IDS.quickInput;
  for (let seed = 0; seed < 16; seed++) {
    const rnd = seeded(seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const platform = seed % 2 === 0 ? 'mac' : 'windows';
    // Names another program holds: C always, A (快速输入's default) in some runs.
    const taken = new Set(rnd() < 0.5 ? [C] : [C, A]);
    const initial: Record<string, string> = {};
    const voice0 = pick([undefined, A, B, C, '']), quick0 = pick([undefined, B, C]);
    if (voice0 !== undefined) initial.voice_hotkey = voice0;
    if (quick0 !== undefined) initial.hotkey_quick_input = quick0;
    const steps = [`${platform} taken=${[...taken].join(',')} config.json=${JSON.stringify(initial)}`];
    const dir = mkdtempSync(join(tmpdir(), 'ptt-hotkeys-')), path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify(initial));
    // The helper's key, and the name its last ptt.register refused ('' after one it took).
    let held: string | null = null, refusedVoice = '', voiceRefusals = 0, quickRefusals = 0;
    const s = setup({ platform, name: current(initial, null, platform).values.voice_hotkey as string,
      savedHotkey: () => (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>).voice_hotkey, helper: {
      'ptt.register': (p) => {
        if (!taken.has(p.combo as string)) {
          held = p.combo as string;
          refusedVoice = '';
          return ok({ registered: true });
        }
        refusedVoice = p.combo as string;
        voiceRefusals += 1;
        return err('hotkey_taken');
      },
      'ptt.unregister': () => {
        held = null;
        return ok({ unregistered: true });
      },
    } });
    const shortcuts = new Set<string>(), quickNotices: [string, string][] = [];
    const hotkeys = new GlobalHotkeys({ platform, log: () => {}, notify: (title, body) => quickNotices.push([title, body]),
      register: (accel) => {
        if ([...taken].some((name) => accelerator(name, platform) === accel)) {
          quickRefusals += 1;
          return false;
        }
        shortcuts.add(accel);
        return true;
      },
      unregister: (accel) => shortcuts.delete(accel) });
    hotkeys.register(current(initial, null, platform).values.hotkey_quick_input as string, QUICK, () => {});
    // As index.ts wires them: a saved hot key goes to its owner, a refused voice key with one kept writes that one back.
    const ctx = { surface: 'main', app: { version: '0.0.0', os: 'test' }, config: { path, supportDir: dir, devResources: null }, agentd: null,
      loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {}, platform,
      saved: { fps: () => {}, hotkey: (key: string, name: string) => {
        if (key === 'voice_hotkey') s.ptt.hotkeySaved(name);
        if (key === 'hotkey_quick_input') hotkeys.update(name, QUICK);
      } },
      unregisteredHotkeys: () => unregisteredHotkeys(null, hotkeys.failed.get(QUICK) ?? null, s.ptt.failedHotkey) } as unknown as OpsContext;
    const ops = new Map(Object.entries(settingsOps(ctx))), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    const settled = async () => {
      await s.settle(20);
      for (const kept of s.refusals.splice(0)) if (kept !== null) saveSettings(path, { voice_hotkey: kept });
    };
    const caps = (name: string) => hotkeyCaps(name, platform);
    const unregistered = (name: string) => i18n.t('settingsItems:messages.unregisteredHotkey', { keys: caps(name) });
    let agentdOn = false, helperOn = false, voiceSeen = 0, quickSeen = 0;
    try {
      for (let step = 0; step < 20; step++) {
        const op = pick(['voice', 'voice', 'quick', 'quick', 'helper', 'agentd'] as const);
        let save: { key: string; id: string; name: string; before: string | null; accepted: boolean } | null = null;
        const counts = [voiceRefusals, quickRefusals, s.notices.length, quickNotices.length];
        if (op === 'helper') {
          steps.push(helperOn ? 'helper restarts' : 'helper starts');
          if (helperOn) {
            s.ptt.helper(false);
            held = null;
          }
          helperOn = true;
          s.ptt.helper(true);
        } else if (op === 'agentd') {
          agentdOn = !agentdOn;
          s.ptt.agentd(agentdOn);
          steps.push(agentdOn ? 'agentd up' : 'agentd down');
        } else {
          const [key, id] = op === 'voice' ? ['voice_hotkey', 'hk_ptt'] : ['hotkey_quick_input', 'hk_quick'];
          const name = pick(op === 'voice' ? [A, B, C, '', 'right_option'] : [A, B, C, '']);
          const before: string | null = op === 'voice' ? held : [...shortcuts][0] ?? null;
          const reply = await call('settings.save', { [id]: name === '' ? '' : webHotkey(name, platform) });
          save = { key, id, name, before, accepted: reply.ok && (reply.value as { error?: string }).error === undefined };
          steps.push(`save ${op} ${name === '' ? '(none)' : name}${save.accepted ? '' : ' refused by the page'}`);
        }
        await settled();
        const at = `seed ${seed}: ${steps.join(' → ')}`;
        const saved = current(JSON.parse(readFileSync(path, 'utf8')), null, platform).values;
        const read = await call('settings.read');
        assert.ok(read.ok, at);
        const view = read.value as { saved: Record<string, unknown>; statuses: Record<string, string | undefined> };
        const voiceSaved = saved.voice_hotkey as string, up = agentdOn && helperOn;
        if (!up || voiceSaved === '') assert.equal(held, null, `${at}: no key while voice cannot record`);
        else if (held === null) {
          assert.deepEqual([view.saved.hk_ptt, view.statuses.hk_ptt, s.ptt.voice], ['', unregistered(voiceSaved), 'on'], `${at}: none runs`);
        } else {
          assert.deepEqual([held, view.saved.hk_ptt, s.ptt.voice], [voiceSaved, webHotkey(voiceSaved, platform), 'on'], `${at}: the saved key runs`);
          assert.equal(view.statuses.hk_ptt, refusedVoice === '' ? undefined
            : i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(refusedVoice), kept: caps(held) }), at);
        }
        const quickSaved = saved.hotkey_quick_input as string, quickHeld = [...shortcuts];
        if (quickSaved === '') assert.deepEqual(quickHeld, [], at);
        else if (quickHeld.length === 0) assert.deepEqual([view.saved.hk_quick, view.statuses.hk_quick], ['', unregistered(quickSaved)], `${at}: none runs`);
        else {
          assert.deepEqual([quickHeld, view.saved.hk_quick, view.statuses.hk_quick],
            [[accelerator(quickSaved, platform)], webHotkey(quickSaved, platform), undefined], `${at}: the saved key runs`);
        }
        if (save?.accepted) {
          const value: unknown = saved[save.key], runs: string | null = save.key === 'voice_hotkey' ? held : quickHeld.length > 0 ? quickSaved : null;
          if (save.name === '') assert.deepEqual([value, runs], ['', null], `${at}: cleared`);
          else if (value !== save.name) {
            // Only a refused voice key with one held before keeps that one, and says so.
            assert.deepEqual([save.key, runs, value, view.statuses[save.id]], ['voice_hotkey', save.before, save.before,
              i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(save.name), kept: caps(save.before ?? '') })], `${at}: kept`);
          }
        }
        // A save the system refuses posts one notice; it names the refused key, and the one still in use, as the page does.
        if (save !== null) {
          const [notices, refused]: number[] = save.key === 'voice_hotkey' ? [s.notices.length - counts[2]!, voiceRefusals - counts[0]!]
            : [quickNotices.length - counts[3]!, quickRefusals - counts[1]!];
          assert.equal(notices, refused, `${at}: notices`);
        }
        for (const [, body] of s.notices.slice(voiceSeen)) {
          assert.ok(body.includes(caps(refusedVoice)) && (held === null || body.includes(caps(held))), `${at}: notice ${body}`);
        }
        voiceSeen = s.notices.length;
        for (const [, body] of quickNotices.slice(quickSeen)) assert.ok(body.includes(caps(hotkeys.failed.get(QUICK) ?? '')), `${at}: notice ${body}`);
        quickSeen = quickNotices.length;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('after any run of saves, helper replies of every kind, restarts, holds, lost releases and language changes, the key the page names runs or waits to register again, only a whole hold sends, and each recording takes the language of its press (200 seeds × 40 steps)', async () => {
  const A = 'control+option+space', B = 'control+option+k', C = 'control+option+j';
  const LANGS = ['zh-CN', 'en-US', 'ja-JP'];
  const ACTIONS = ['save', 'save', 'save', 'ok', 'ok', 'ok', 'refuse', 'timeout', 'protocol', 'exit', 'reconnect', 'down', 'down',
    'up', 'up', 'lost', 'lang'] as const;
  for (let seed = 0; seed < 200; seed++) {
    const rnd = seeded(1000 + seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    // config.json voice_hotkey, as index.ts writes it for a save and for a refused key with one kept.
    let saved = A, lastSave = A, lastRefused = false, pinned = 'zh-CN', helperUp = true, held: string | null = null, finger = false;
    /** The register requests the helper has not answered, oldest first. */
    const pending: { combo: string; resolve: (a: FakeAnswer) => void }[] = [];
    /** The key events in order: delivered as ptt.down or ptt.up, or a release the helper never reported. */
    const keys: ('down' | 'up' | 'lost')[] = [];
    /** The reply language at each key event, by index in `keys`. */
    const pinnedAt: string[] = [];
    const key = (event: 'down' | 'up' | 'lost') => {
      keys.push(event);
      pinnedAt.push(pinned);
    };
    const presses = new Map<string, { from: number; pinned: string }>();
    const stops: boolean[] = [], wrong: string[] = [];
    const steps: string[] = [];
    const s = setup({ locale: async () => pinned, savedHotkey: () => saved, helper: {
      'ptt.register': (p) => {
        if (!helperUp) return err('helper_exited');
        const answer = later<FakeAnswer>();
        pending.push({ combo: p.combo as string, resolve: answer.resolve });
        return answer.promise;
      },
      'ptt.unregister': () => {
        if (!helperUp) return err('helper_exited');
        held = null;
        return ok({ unregistered: true });
      },
      'mic.start': (p) => {
        if (!helperUp) return err('helper_exited');
        const from = keys.lastIndexOf('down');
        presses.set(p.session as string, { from, pinned: from < 0 ? '' : pinnedAt[from]! });
        if (p.locale !== presses.get(p.session as string)!.pinned) wrong.push(`mic.start ${String(p.locale)} for a press in ${presses.get(p.session as string)!.pinned}`);
        return ok({ session: p.session, locale: p.locale, sample_rate: 48000 });
      },
      'mic.stop': (p) => {
        if (!helperUp) return err('helper_exited');
        if (p.discard !== true) {
          const since = keys.slice(presses.get(p.session as string)?.from ?? keys.length);
          stops.push(since.length > 1 && since[0] === 'down' && since.at(-1) === 'up' && !since.includes('lost'));
        }
        return ok({ session: p.session, text: '明天下午三点开会', duration_ms: 900 });
      },
    }, agentd: { 'POST /say': () => {
      if (stops.at(-1) !== true) wrong.push('/say without its press and release');
      return { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } };
    } } });
    const exit = () => {
      helperUp = false;
      held = null;
      if (finger) key('lost');
      finger = false;
      for (const p of pending.splice(0)) p.resolve(err('helper_exited'));
      s.ptt.helper(false);
    };
    s.ptt.helper(true);
    s.ptt.agentd(true);
    await s.settle(20);
    for (let step = 0; step < 40; step++) {
      const action = pick(ACTIONS);
      if (action === 'save') {
        const name = pick([A, B, C, '']);
        saved = lastSave = name;
        lastRefused = false;
        steps.push(`save ${name || '(none)'}`);
        s.ptt.hotkeySaved(name);
      } else if (action === 'ok' || action === 'refuse' || action === 'timeout' || action === 'protocol') {
        const p = pending.shift();
        if (p === undefined) continue;
        // A reply lost on its way may come after the helper took the key, or before.
        const took = action === 'ok' || (action !== 'refuse' && rnd() < 0.5);
        if (took) held = p.combo;
        if (action === 'refuse' && p.combo === lastSave) lastRefused = true;
        steps.push(`${p.combo} ${action}${took ? ' (taken)' : ''}`);
        p.resolve(action === 'ok' ? ok({ registered: true }) : err({ refuse: 'hotkey_taken', timeout: 'helper_timeout', protocol: 'protocol_error' }[action]));
      } else if (action === 'exit') {
        if (!helperUp) continue;
        steps.push('helper exits');
        exit();
      } else if (action === 'reconnect') {
        steps.push(helperUp ? 'helper restarts' : 'helper starts');
        if (helperUp) exit();
        helperUp = true;
        s.ptt.helper(true);
        await s.settle(20);
        assert.deepEqual(pending.map((p) => p.combo), saved === '' ? [] : [saved], `seed ${seed}: ${steps.join(' → ')}: registers the key saved`);
      } else if (action === 'down') {
        if (!helperUp || held === null || finger) continue;
        finger = true;
        key('down');
        steps.push('down');
        s.ptt.event('ptt.down', {});
      } else if (action === 'up' || action === 'lost') {
        if (!finger) continue;
        finger = false;
        key(action === 'up' && helperUp ? 'up' : 'lost');
        steps.push(action);
        if (action === 'up' && helperUp) s.ptt.event('ptt.up', {});
      } else {
        pinned = pick(LANGS);
        steps.push(`chat in ${pinned}`);
      }
      await s.advance(150 + Math.floor(rnd() * 300));
      for (const kept of s.refusals.splice(0)) if (kept !== null) saved = kept;
      const at = `seed ${seed}: ${steps.join(' → ')}`;
      assert.deepEqual(wrong, [], at);
      if (!helperUp || pending.length > 0) continue;
      const failed = s.ptt.failedHotkey;
      // The page shows the saved key as running, or another refused with the saved one kept: the helper holds the saved one.
      if (saved === '') assert.equal(held, null, `${at}: no key`);
      else if (failed !== saved) assert.equal(held, saved, `${at}: the page names ${saved} as running`);
      // Else the page says the saved key did not register, until it does at the latest at a restart; the page's microphone stays on.
      else assert.equal(s.ptt.voice, 'on', `${at}: ${saved} waits to register`);
      // Only a key the helper refused takes the user's last save back.
      if (saved !== lastSave) assert.ok(lastRefused, `${at}: config.json names ${saved} though the helper never refused the last save ${lastSave}`);
    }
  }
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

  let started = later<FakeAnswer>();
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
  assert.deepEqual(s.last(), { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.nothingHeard') });
  assert.deepEqual(s.escape.calls, ['hold', 'release']);
  assert.equal(s.ptt.held, false);
});

test('mic.lost ends a hold or a 按一下说话 recording without sending it and says the chosen microphone is gone', async () => {
  for (const tap of [false, true]) {
    const s = setup({ micDevice: () => 'usb-mic' });
    await s.up();
    if (tap) s.ptt.tap();
    else await s.event('ptt.down');
    await s.advance(900);
    const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
    await s.event('mic.lost', { session: 'other' });
    assert.ok(!s.ops().includes('mic.stop'));
    await s.event('mic.lost', { session });
    assert.deepEqual(s.last(), { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.micLost') });
    if (tap) assert.deepEqual(s.escape.calls, ['hold', 'release']);
    else await s.event('ptt.up');
    assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p), [{ session, discard: true }]);
    assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  }
});

test('a release while the microphone starts stops it once it runs; a press again before that keeps it going', async () => {
  let started = later<FakeAnswer>();
  const s = setup({ helper: { 'mic.start': () => started.promise } });
  await s.up();
  await s.hold(500);
  assert.ok(!s.ops().includes('mic.stop'));
  started.resolve(ok({ session: 's', locale: 'zh-CN', sample_rate: 48000 }));
  await s.settle(20);
  assert.ok(s.ops().includes('mic.stop'), 'stopped as soon as it started');
  assert.equal(s.posts.at(-1)![0], 'POST /say');

  started = later<FakeAnswer>();
  const again = setup({ helper: { 'mic.start': () => started.promise } });
  await again.up();
  await again.hold(300);
  await again.event('ptt.down');
  started.resolve(ok({ session: 's', locale: 'zh-CN', sample_rate: 48000 }));
  await again.settle(20);
  assert.ok(!again.ops().includes('mic.stop'), 'held again');
  assert.equal(again.last()?.phase, 'listening');
});

test('a microphone that does not start says why for 1.5 s and sends nothing; permission_denied is the denied card', async () => {
  for (const [code, shown] of [['mic_busy', '麦克风正在被使用，请先停止另一处录音'], ['no_audio_device', '未检测到可用的麦克风设备'],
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

test('an undecided microphone is asked for; granted tells to hold again, refused shows mic_denied; both go after 1.5 s', async () => {
  for (const [state, shown] of [['granted', { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.micAllowed') }], ['denied', { phase: 'error', error: 'mic_denied' }]] as const) {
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
    const fetched = later<FakeAnswer>();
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

test('a pending or failing prewarm never blocks recording or submit', async () => {
  // A pending prewarm goes out once per press and never holds up /say.
  const never = later<{ status: number; body: unknown }>();
  const pending = setup({ agentd: { 'POST /chat/prewarm': () => never.promise } });
  await pending.up();
  await pending.event('ptt.down');
  const s1 = pending.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await pending.event('speech.partial', { session: s1, text: '开始说' });
  await pending.event('speech.partial', { session: s1, text: '开始说了' });
  assert.equal(pending.posts.filter(([p]) => p === 'POST /chat/prewarm').length, 1);
  await pending.advance(600);
  await pending.event('ptt.up');
  assert.equal(pending.posts.filter(([p]) => p === 'POST /say').length, 1, 'submit does not wait for prewarm');
  assert.equal(pending.last()?.phase, 'sent');

  // agentd refusing the prewarm is swallowed.
  const down = setup({ agentd: { 'POST /chat/prewarm': 'down' } });
  await down.up();
  await down.event('ptt.down');
  const s2 = down.requests.filter(([op]) => op === 'mic.start').at(-1)![1].session;
  await down.event('speech.partial', { session: s2, text: '测试' });
  await down.advance(600);
  await down.event('ptt.up');
  assert.equal(down.posts.filter(([p]) => p === 'POST /say').length, 1);
  assert.equal(down.last()?.phase, 'sent');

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

const said = (key: 'tooShort' | 'notSent' | 'micAllowed' | 'notStarted' | 'micSilent' | 'micDenied' | 'modelNeeded' | 'downloading'
  | 'unavailable' | 'busy' | 'stopped') => i18n.t(`appCommon:pushToTalk.hint.${key}`);

/** A talk call's answer once what is queued has run; 'pending' while none came. */
async function answered(told: Promise<string | null>): Promise<string | null | 'pending'> {
  let why: string | null | 'pending' = 'pending';
  void told.then((w) => { why = w; });
  await settle(20);
  return why;
}

test('a microphone that goes quiet for good in a hold (mic.silence without 按一下说话) drops the recording and says so, heard or not', async () => {
  for (const [from, heard] of [['key', true], ['key', false], ['talk', true], ['talk', false]] as const) {
    const name = `${from} heard=${heard}`;
    const s = setup();
    await s.up();
    const answer = from === 'talk' ? s.ptt.talk('start') : null;
    if (from === 'key') await s.event('ptt.down');
    await s.advance(900);
    const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
    await s.event('speech.partial', { session, text: '明天下午' });
    await s.event('mic.silence', { session, heard });
    assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p), [{ session, discard: true }], name);
    assert.deepEqual(s.last(), { phase: 'error', error: said('micSilent') }, name);
    assert.ok(s.logs.includes('VOICE mic_silent'), name);
    if (answer) assert.equal(await answered(answer), said('micSilent'), name);
    if (from === 'key') await s.event('ptt.up');
    else assert.equal(await answered(s.ptt.talk('stop')), null, name);
    await s.advance(900);
    assert.ok(!s.posts.some(([p]) => p === 'POST /say'), name);
  }
});

test('each 说话 start answers its caller once: on the start while held, else on the release, with why nothing was sent', async () => {
  // Voice off: why, at once.
  const off = setup();
  off.ptt.helper(true);
  await off.settle(20);
  assert.equal(await answered(off.ptt.talk('start')), said('unavailable'));
  assert.equal(await answered(off.ptt.talk('stop')), null);
  assert.ok(!off.ops().includes('mic.start'));

  // Sent: the start answers null at the release, the release null once /say took it.
  const sent = setup();
  await sent.up();
  const start = sent.ptt.talk('start');
  await sent.advance(900);
  const second = await answered(sent.ptt.talk('start'));
  assert.equal(second, said('busy'), 'a second start while one records');
  const stop = sent.ptt.talk('stop');
  assert.deepEqual([await answered(start), await answered(stop)], [null, null]);
  assert.equal(sent.posts.filter(([p]) => p === 'POST /say').length, 1);

  // The hot key records: 说话 is busy, and its release leaves the key's recording alone.
  const key = setup();
  await key.up();
  await key.event('ptt.down');
  await key.advance(900);
  assert.equal(await answered(key.ptt.talk('start')), said('busy'));
  assert.equal(await answered(key.ptt.talk('stop')), null);
  assert.ok(!key.ops().includes('mic.stop'));
  await key.event('ptt.up');
  assert.equal(key.posts.filter(([p]) => p === 'POST /say').length, 1);

  // Ended before recording, while held: the start says why.
  for (const [name, helper, why] of [
    ['denied', { 'permissions.status': ok({ microphone: 'denied' }) }, said('micDenied')],
    ['model missing', { 'speech.model': MISSING }, said('modelNeeded')],
    ['no helper answer', { 'mic.start': err('helper_timeout') }, said('notStarted')],
    ['busy microphone', { 'mic.start': err('mic_busy') }, i18n.t('appCommon:pushToTalk.startFailed.mic_busy')],
  ] as const) {
    const s = setup({ helper: helper as Record<string, Answer> });
    await s.up();
    assert.equal(await answered(s.ptt.talk('start')), why, name);
    assert.equal(await answered(s.ptt.talk('stop')), null, name);
  }
  const fetching = later<FakeAnswer>();
  const downloading = setup({ helper: { 'speech.model': MISSING, 'speech.fetch': () => fetching.promise } });
  await downloading.up();
  await downloading.hold(800);
  void downloading.ptt.download();
  await downloading.settle(20);
  assert.equal(await answered(downloading.ptt.talk('start')), said('downloading'));
  assert.ok(downloading.logs.includes('VOICE model_downloading') && downloading.logs.includes('VOICE model_missing'));

  // Let go before the microphone opened: the release says too short.
  const locale = later<string>();
  const quick = setup({ locale: () => locale.promise });
  await quick.up();
  const quickStart = quick.ptt.talk('start');
  await quick.settle(20);
  const quickStop = quick.ptt.talk('stop');
  assert.equal(await answered(quickStart), null);
  locale.resolve('zh-CN');
  assert.equal(await answered(quickStop), said('tooShort'));

  // Let go while mic.start is out: the release answers once the helper does, here with its timeout.
  const opening = later<FakeAnswer>();
  const slow = setup({ helper: { 'mic.start': () => opening.promise } });
  await slow.up();
  const slowStart = slow.ptt.talk('start');
  await slow.advance(500);
  let slowWhy: string | null | undefined;
  void slow.ptt.talk('stop').then((why) => { slowWhy = why; });
  assert.equal(await answered(slowStart), null);
  await slow.settle(20);
  assert.equal(slowWhy, undefined, 'waits for the helper');
  opening.resolve(err('helper_timeout'));
  await slow.settle(20);
  assert.equal(slowWhy, said('notStarted'));

  // An undecided microphone: the prompt's answer comes on the start, the release had nothing to say.
  const asked = later<FakeAnswer>();
  const prompt = setup({ helper: { 'permissions.status': ok({ microphone: 'notDetermined' }), 'permissions.request': () => asked.promise } });
  await prompt.up();
  const promptStart = prompt.ptt.talk('start');
  await prompt.settle(20);
  assert.equal(await answered(prompt.ptt.talk('stop')), null);
  asked.resolve(ok({ state: 'granted' }));
  assert.equal(await answered(promptStart), said('micAllowed'));

  // agentd refused or did not answer /say: the release says so.
  for (const [answer, why] of [[{ status: 409, body: { error: 'switching' } }, i18n.t('appCommon:pushToTalk.rejected.switching')],
    ['down', said('notSent')]] as const) {
    const s = setup({ agentd: { 'POST /say': answer } });
    await s.up();
    void s.ptt.talk('start');
    await s.advance(900);
    assert.equal(await answered(s.ptt.talk('stop')), why);
  }

  // Voice going off mid-hold ends it: the start says it stopped.
  const gone = setup();
  await gone.up();
  const goneStart = gone.ptt.talk('start');
  await gone.advance(900);
  gone.ptt.agentd(false);
  assert.equal(await answered(goneStart), said('stopped'));
  assert.equal(await answered(gone.ptt.talk('stop')), null);

  // A new press while /say is out takes over: the earlier release answers null at once, and only the new press its own.
  const saying = later<{ status: number; body: unknown }>();
  let says = 0;
  const over = setup({ agentd: { 'POST /say': () => (++says === 1 ? saying.promise : Promise.resolve({ status: 202, body: { line_id: 'l2' } })) } });
  await over.up();
  void over.ptt.talk('start');
  await over.advance(900);
  let overWhy: string | null | undefined;
  void over.ptt.talk('stop').then((why) => { overWhy = why; });
  await over.settle(20);
  assert.equal(overWhy, undefined);
  const next = over.ptt.talk('start');
  await over.settle(20);
  assert.equal(overWhy, null);
  saying.resolve({ status: 409, body: { error: 'switching' } });
  await over.advance(900);
  const nextStop = over.ptt.talk('stop');
  assert.deepEqual([await answered(next), await answered(nextStop)], [null, null]);
  assert.equal(over.last()?.phase, 'sent');
});

test('any interleaving of 说话 starts and releases, helper answers, timeouts and exits, mic events and voice going off answers each start once, with the microphone closed (150 seeds × 40 steps)', async () => {
  const DEFERRED = ['permissions.status', 'permissions.request', 'speech.model', 'mic.start', 'mic.stop'] as const;
  const ACTIONS = ['start', 'start', 'stop', 'stop', 'answer', 'answer', 'answer', 'answer', 'answer', 'answer', 'silence', 'lost', 'off',
    'on', 'on', 'on', 'restart', 'advance', 'advance'] as const;
  for (let seed = 0; seed < 150; seed++) {
    const rnd = seeded(7000 + seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const queue: { op: string; params: Record<string, unknown>; resolve: (a: FakeAnswer) => void }[] = [];
    const defer = (op: string): Answer => (params) => {
      const a = later<FakeAnswer>();
      queue.push({ op, params, resolve: a.resolve });
      return a.promise;
    };
    let sends = 0;
    const opened = new Set<string>();
    const s = setup({ helper: Object.fromEntries(DEFERRED.map((op) => [op, defer(op)])), agentd: { 'POST /say': () => {
      if (rnd() < 0.3) return { status: 409, body: { error: 'switching' } };
      sends += 1;
      return { status: 202, body: { line_id: 'l1' } };
    } } });
    const reply = (q: typeof queue[number], timeout: boolean): FakeAnswer => {
      if (timeout || rnd() < 0.1) return err(pick(['helper_timeout', 'helper_exited']));
      switch (q.op) {
        case 'permissions.status': return ok({ microphone: pick(['granted', 'granted', 'granted', 'granted', 'denied', 'notDetermined']) });
        case 'permissions.request': return ok({ state: pick(['granted', 'denied']) });
        case 'speech.model': return ok({ state: pick(['ready', 'ready', 'missing']), bytes: 1, source: 'example.org' });
        case 'mic.start': {
          if (rnd() < 0.1) return err(pick(['mic_busy', 'permission_denied', 'model_missing']));
          opened.add(q.params.session as string);
          return ok({ session: q.params.session, locale: q.params.locale, sample_rate: 16000, device: null });
        }
        default: return ok({ session: q.params.session, text: pick(['', '明天开会', '明天开会', '明天开会']), duration_ms: 1 });
      }
    };
    const answers: { from: 'start' | 'stop'; why?: string | null; refused?: boolean; heldThen?: boolean }[] = [];
    const steps: string[] = [];
    const at = () => `seed ${seed}: ${steps.join(' → ')}`;
    s.ptt.helper(true);
    s.ptt.agentd(true);
    await s.settle(20);
    for (let step = 0; step < 40; step++) {
      const action = pick(ACTIONS);
      steps.push(action);
      if (action === 'start' || action === 'stop') {
        // A start during the microphone prompt is a case of its own above.
        if (action === 'start' && queue.some((q) => q.op === 'permissions.request')) continue;
        const a: typeof answers[number] = { from: action };
        answers.push(a);
        void s.ptt.talk(action).then((why) => {
          a.why = why;
          a.refused = why === said('busy') || why === said('unavailable');
          a.heldThen = s.ptt.held;
        });
      } else if (action === 'answer') {
        if (queue.length === 0) continue;
        // Mostly in order, as one helper answers; sometimes out of it.
        const q = queue.splice(rnd() < 0.7 ? 0 : Math.floor(rnd() * queue.length), 1)[0]!;
        steps[steps.length - 1] = `answer ${q.op}`;
        q.resolve(reply(q, false));
      } else if (action === 'silence' || action === 'lost') {
        const session = s.requests.filter(([op]) => op === 'mic.start').at(-1)?.[1].session;
        if (session !== undefined) s.ptt.event(action === 'lost' ? 'mic.lost' : 'mic.silence', { session, heard: rnd() < 0.5 });
      } else if (action === 'off' || action === 'on') {
        s.ptt.agentd(action === 'on');
      } else if (action === 'restart') {
        for (const q of queue.splice(0)) q.resolve(err('helper_exited'));
        s.ptt.helper(false);
        s.ptt.helper(true);
      } else {
        await s.advance(Math.floor(rnd() * 2000));
      }
      await s.settle(20);
      for (const a of answers) {
        if (a.from === 'start' && typeof a.why === 'string' && !a.refused) assert.equal(a.heldThen, false, `${at()}: told why while it still records`);
      }
    }
    // The user lets go; every helper request out times out, as the connection's own timeout ends it.
    steps.push('stop, then every request times out');
    void s.ptt.talk('stop').then((why) => answers.push({ from: 'stop', why }));
    for (let round = 0; round < 4; round++) {
      await s.settle(20);
      for (const q of queue.splice(0)) q.resolve(reply(q, true));
      await s.advance(2000);
    }
    assert.ok(answers.every((a) => a.why !== undefined), `${at()}: a talk call never answered`);
    const starts = answers.filter((a) => a.from === 'start').length, whys = answers.filter((a) => typeof a.why === 'string').length;
    assert.equal(whys + sends, starts, `${at()}: ${whys} answers with why and ${sends} sent for ${starts} starts`);
    const stopped = new Set(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p.session));
    assert.deepEqual([...opened].filter((session) => !stopped.has(session)), [], `${at()}: a microphone left open`);
  }
});

/** A page's web contents as Electron reports its document ending. */
function page() {
  return Object.assign(new EventEmitter(), { destroyed: false, isDestroyed() { return this.destroyed; } });
}
const PAGE_ENDS = [
  ['closed', (p: ReturnType<typeof page>) => { p.destroyed = true; p.emit('destroyed'); }],
  ['reloaded', (p: ReturnType<typeof page>) => p.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
  ['crashed', (p: ReturnType<typeof page>) => p.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })],
] as const;

test('a 说话 press whose page closes, loads again or crashes ends as cancelled: the microphone closes unsent and a later release sends nothing', async () => {
  for (const [name, end] of PAGE_ENDS) {
    const s = setup();
    await s.up();
    const p = page();
    const start = s.ptt.talkFrom('start', p);
    await s.advance(900);
    const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
    end(p);
    await s.settle(20);
    assert.equal(await answered(start), said('stopped'), name);
    assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, q]) => q), [{ session, discard: true }], name);
    assert.equal(s.ptt.held, false, name);
    assert.equal(await answered(s.ptt.talkFrom('stop', page())), null, name);
    await s.event('ptt.up');
    await s.advance(900);
    assert.ok(!s.posts.some(([q]) => q === 'POST /say'), name);
    assert.equal(s.requests.filter(([op]) => op === 'mic.stop').length, 1, name);
    assert.equal(p.listenerCount('render-process-gone') + p.listenerCount('did-start-navigation') + p.listenerCount('destroyed'), 0, name);
  }

  // Gone while the microphone starts: it closes as soon as it opens.
  const opening = later<FakeAnswer>();
  const slow = setup({ helper: { 'mic.start': () => opening.promise } });
  await slow.up();
  const p = page();
  const slowStart = slow.ptt.talkFrom('start', p);
  await slow.advance(500);
  p.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  opening.resolve(ok({ session: 'ptt-1', locale: 'zh-CN', sample_rate: 48000 }));
  await slow.advance(900);
  assert.equal(await answered(slowStart), said('stopped'));
  assert.deepEqual(slow.requests.filter(([op]) => op === 'mic.stop').map(([, q]) => q), [{ session: 'ptt-1', discard: true }]);
  assert.ok(!slow.posts.some(([q]) => q === 'POST /say'));
});

test('a 说话 press whose page stays, or loads a frame or an anchor, sends on its release; that page going afterwards ends no later press', async () => {
  const s = setup();
  await s.up();
  const p = page();
  const start = s.ptt.talkFrom('start', p);
  await s.advance(900);
  p.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  p.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  const stop = s.ptt.talkFrom('stop', p);
  assert.deepEqual([await answered(start), await answered(stop)], [null, null]);
  assert.equal(s.posts.filter(([q]) => q === 'POST /say').length, 1);
  assert.equal(p.listenerCount('render-process-gone') + p.listenerCount('did-start-navigation') + p.listenerCount('destroyed'), 0);

  // The next press is the hot key's: the earlier page closing leaves it alone.
  await s.event('ptt.down');
  await s.advance(900);
  p.destroyed = true;
  p.emit('destroyed');
  await s.event('ptt.up');
  await s.advance(900);
  assert.equal(s.posts.filter(([q]) => q === 'POST /say').length, 2);
});

test('while a hot key is recorded the helper holds no hold-to-talk key; once it ends the saved key registers again, one saved meanwhile in its place', async () => {
  const s = setup();
  const keys = () => s.requests.filter(([op]) => op.startsWith('ptt.'));
  await s.up();
  assert.deepEqual(keys(), [['ptt.register', { combo: 'control+option+space' }]]);
  s.ptt.pause(true);
  await s.settle(20);
  assert.deepEqual(keys().slice(1), [['ptt.unregister', {}]], 'the key goes while recording');
  s.ptt.pause(false);
  await s.settle(20);
  assert.deepEqual(keys().slice(2), [['ptt.register', { combo: 'control+option+space' }]], 'and comes back after');

  s.ptt.pause(true);
  await s.settle(20);
  s.ptt.hotkeySaved('control+option+v');
  await s.settle(20);
  assert.deepEqual(keys().slice(3), [['ptt.unregister', {}]], 'a key saved while recording registers nothing yet');
  s.ptt.pause(false);
  await s.settle(20);
  assert.deepEqual(keys().slice(4), [['ptt.register', { combo: 'control+option+v' }]]);
  assert.equal(s.ptt.voice, 'on');
});

test('a press the helper sends while the key is let go for a recording starts nothing; its release is taken', async () => {
  const unregistered = later<FakeAnswer>();
  const s = setup({ helper: { 'ptt.unregister': () => unregistered.promise } });
  await s.up();
  s.ptt.pause(true);
  await s.settle(20);
  await s.event('ptt.down');
  assert.equal(s.ptt.held, false);
  unregistered.resolve(ok({ unregistered: true }));
  await s.advance(900);
  assert.ok(!s.ops().includes('mic.start'), 'no recording waits for a release that never comes');
  await s.event('ptt.up');
  await s.advance(900);
  assert.deepEqual([s.ptt.held, s.posts.filter(([p]) => p === 'POST /say').length], [false, 0]);
  s.ptt.pause(false);
  await s.settle(20);
  await s.hold(900);
  await s.advance(900);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1, 'the key registered again records');
});

test('the microphone prompt\'s answer goes to the press that asked: a press begun while it was up records, sends and answers its own caller', async () => {
  for (const state of ['granted', 'denied'] as const) {
    const asked = later<FakeAnswer>();
    let statuses = 0;
    const s = setup({ helper: { 'permissions.status': () => ok({ microphone: ++statuses <= 2 ? 'notDetermined' : 'granted' }),
      'permissions.request': () => asked.promise } });
    await s.up();
    const first = s.ptt.talk('start');
    await s.settle(20);
    assert.equal(await answered(s.ptt.talk('stop')), null, state);
    const second = s.ptt.talk('start');
    await s.advance(900);
    assert.ok(s.ops().includes('mic.start'), `${state}: the second press records`);
    asked.resolve(ok({ state }));
    await s.settle(20);
    assert.equal(await answered(first), said(state === 'granted' ? 'micAllowed' : 'micDenied'), state);
    assert.equal(await answered(second), 'pending', `${state}: the second press is still held`);
    assert.equal(s.last()?.phase, 'listening', state);
    const stop = s.ptt.talk('stop');
    assert.deepEqual([await answered(second), await answered(stop)], [null, null], state);
    assert.equal(s.posts.filter(([q]) => q === 'POST /say').length, 1, state);
  }
});

test('with no hold key saved 说话 shows on and records, as it does; the panel gets no shared voice without a key', async () => {
  const s = setup({ name: '' });
  s.ptt.helper(true);
  await s.settle(20);
  assert.equal(s.ptt.voice, 'off', 'not before agentd runs');
  s.ptt.agentd(true);
  await s.settle(20);
  assert.deepEqual(s.ops().filter((op) => op.startsWith('ptt.')), []);
  assert.deepEqual([s.ptt.voice, s.ptt.canShare], ['on', false]);
  const start = s.ptt.talk('start');
  await s.advance(900);
  const stop = s.ptt.talk('stop');
  assert.deepEqual([await answered(start), await answered(stop)], [null, null]);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  s.closedUnlessShown();
});

test('a key refused with none kept is asked again only by a helper restart or saving it again, and only then is the page told again', async () => {
  for (const code of ['hotkey_taken', 'bad_hotkey']) {
    const s = setup({ name: 'right_option', savedHotkey: () => 'right_option', helper: { 'ptt.register': err(code) } });
    const registers = () => s.ops().filter((op) => op === 'ptt.register').length;
    await s.up();
    assert.deepEqual([registers(), s.refusals.length, s.ptt.failedHotkey], [1, 1, 'right_option'], code);
    // agentd's state again, agentd restarting, a shortcut recorded and given up.
    s.ptt.agentd(true);
    s.ptt.agentd(false);
    s.ptt.agentd(true);
    s.ptt.pause(true);
    s.ptt.pause(false);
    await s.settle(20);
    assert.deepEqual([registers(), s.refusals.length, s.ptt.failedHotkey, s.ptt.voice], [1, 1, 'right_option', 'on'], code);
    s.ptt.helper(false);
    s.ptt.helper(true);
    await s.settle(20);
    assert.deepEqual([registers(), s.refusals.length], [2, 2], `${code}: the restarted helper is asked`);
    s.ptt.hotkeySaved('right_option');
    await s.settle(20);
    assert.deepEqual([registers(), s.refusals.length], [3, 3], `${code}: saving it again asks again`);
  }
});

test('a key refused for a missing grant is asked again at each sync and the page told once; it registers once the grant is there', async () => {
  let granted = false;
  const s = setup({ name: 'right_option', savedHotkey: () => 'right_option',
    helper: { 'ptt.register': () => (granted ? ok({ registered: true }) : err('permission_denied')) } });
  const registers = () => s.ops().filter((op) => op === 'ptt.register').length;
  await s.up();
  const asked = registers();
  assert.deepEqual([s.refusals.length, s.ptt.failedHotkey], [1, 'right_option']);
  s.ptt.agentd(false);
  s.ptt.agentd(true);
  await s.settle(20);
  assert.deepEqual([registers() > asked, s.refusals.length, s.ptt.failedHotkey], [true, 1, 'right_option'], 'asked again, the page not told again');
  granted = true;
  s.ptt.agentd(false);
  s.ptt.agentd(true);
  await s.settle(20);
  assert.equal(s.ptt.failedHotkey, null, 'the grant given outside the app is picked up');
});

test('a download ask that comes while a press records leaves the recording shown', async () => {
  const s = setup();
  await s.up();
  void s.ptt.talk('start');
  await s.advance(900);
  assert.equal(s.last()?.phase, 'listening');
  s.ptt.offerModel('ja-JP', { bytes: 1, source: 'synthetic' });
  assert.equal(s.last()?.phase, 'listening', 'the microphone is open: its hint stays');
});

test('a key saved while the old one is held, whose register goes unanswered, ends that recording unsent, as the helper may send no release of the old key', async () => {
  const s = setup({ helper: { 'ptt.register': (p) => (p.combo === 'control+option+k' ? err('helper_timeout') : ok({ registered: true })) } });
  await s.up();
  await s.event('ptt.down');
  await s.advance(900);
  const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
  s.ptt.hotkeySaved('control+option+k');
  await s.advance(900);
  assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p), [{ session, discard: true }]);
  assert.deepEqual([s.ptt.held, s.last()], [false, { phase: 'idle' }]);
  s.closedUnlessShown();
  // A release of the old key the helper still sends sends nothing.
  await s.event('ptt.up');
  await s.advance(900);
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
  s.closedUnlessShown();
});

test('right Option typing while a combination saved over it registers is still typing; the combination starts at once once it holds', async () => {
  const registered = later<FakeAnswer>();
  const s = setup({ name: 'right_option', helper: { 'ptt.register': (p) => (p.combo === 'right_option' ? ok({ registered: true }) : registered.promise) } });
  await s.up();
  s.ptt.hotkeySaved('control+option+k');
  await s.settle(20);
  await s.event('ptt.down');
  await s.advance(50);
  await s.event('ptt.typed');
  await s.advance(400);
  await s.event('ptt.up');
  await s.advance(900);
  assert.ok(!s.ops().includes('mic.start'), s.ops().join(' '));
  assert.ok(!s.posts.some(([p]) => p === 'POST /turn/cancel' || p === 'POST /say'), 'Option typing neither stops her nor sends');
  registered.resolve(ok({ registered: true }));
  await s.settle(20);
  await s.event('ptt.down');
  await s.event('ptt.typed');
  assert.ok(s.ops().includes('mic.start'), 'the combination records with no window to wait out');
  await s.advance(900);
  await s.event('ptt.up');
  await s.advance(900);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  s.closedUnlessShown();
});

test('a page closing while its press waits on the microphone prompt leaves the recording another page started; a refused start ends no one\'s', async () => {
  const asked = later<FakeAnswer>();
  let statuses = 0;
  const s = setup({ helper: { 'permissions.status': () => ok({ microphone: ++statuses <= 2 ? 'notDetermined' : 'granted' }),
    'permissions.request': () => asked.promise } });
  await s.up();
  const a = page(), b = page();
  const first = s.ptt.talkFrom('start', a);
  await s.settle(20);
  assert.equal(await answered(s.ptt.talkFrom('stop', a)), null);
  const second = s.ptt.talkFrom('start', b);
  await s.advance(900);
  assert.equal(s.micOpen.size, 1);
  a.destroyed = true;
  a.emit('destroyed');
  await s.settle(20);
  const gone = page();
  gone.destroyed = true;
  assert.equal(await answered(s.ptt.talkFrom('start', gone)), said('busy'));
  assert.deepEqual([await answered(second), s.micOpen.size, s.last()?.phase], ['pending', 1, 'listening']);
  asked.resolve(ok({ state: 'granted' }));
  await s.settle(20);
  assert.equal(await answered(first), said('micAllowed'));
  const stop = s.ptt.talkFrom('stop', b);
  assert.deepEqual([await answered(second), await answered(stop)], [null, null]);
  assert.equal(s.posts.filter(([q]) => q === 'POST /say').length, 1);
  s.closedUnlessShown();
});

test('recording a shortcut keeps the panel\'s voice: the key let go for it is no loss of the shared voice, though agentd stopping is', async () => {
  const shares: boolean[] = [];
  const s = setup({ onAvailability: () => shares.push(s.ptt.canShare) });
  await s.up();
  assert.equal(s.ptt.canShare, true);
  shares.length = 0;
  s.ptt.pause(true);
  await s.settle(20);
  s.ptt.pause(false);
  await s.settle(20);
  assert.deepEqual(shares, [true, true]);
  s.ptt.pause(true);
  await s.settle(20);
  s.ptt.agentd(false);
  await s.settle(20);
  assert.equal(shares.at(-1), false);
});

test('a press whose language read is slow opens the microphone in the language last read and sends once the read agrees; words heard in another language are not sent', async () => {
  let reading: ReturnType<typeof later<string>> | null = null;
  const s = setup({ locale: () => reading?.promise ?? Promise.resolve('zh-CN') });
  const says = () => s.posts.filter(([p]) => p === 'POST /say').length;
  const starts = () => s.requests.filter(([op]) => op === 'mic.start').map(([, p]) => p.locale);
  await s.up();
  await s.hold(500);
  await s.advance(900);
  assert.deepEqual([starts(), says()], [['zh-CN'], 1]);

  reading = later<string>();
  await s.event('ptt.down');
  await s.advance(200);
  assert.deepEqual(starts(), ['zh-CN', 'zh-CN'], 'opened before the read answers');
  await s.advance(300);
  await s.event('ptt.up');
  await s.advance(900);
  assert.equal(says(), 1, 'nothing sent before the read answers');
  reading.resolve('zh-CN');
  await s.settle(20);
  assert.deepEqual([says(), s.last()?.phase], [2, 'sent']);
  s.closedUnlessShown();

  reading = later<string>();
  await s.hold(500);
  reading.resolve('en-US');
  await s.settle(20);
  assert.deepEqual([starts().length, says(), s.last()], [3, 2, { phase: 'error', error: said('notSent') }]);
  s.closedUnlessShown();

  // No model known ready for the language read last: the press waits for its read, as the first press of a run does.
  reading = later<string>();
  await s.event('ptt.down');
  await s.advance(200);
  assert.equal(starts().length, 3);
  reading.resolve('en-US');
  await s.advance(300);
  await s.event('ptt.up');
  await s.advance(900);
  assert.deepEqual([starts().at(-1), says()], ['en-US', 3]);
  s.closedUnlessShown();
});

test('a new press while the last release waits for its language read sends that recording with its own press time', async () => {
  let reading: ReturnType<typeof later<string>> | null = null;
  const s = setup({ locale: () => reading?.promise ?? Promise.resolve('zh-CN') });
  const t = 1_800_000_000_000;
  await s.up();
  await s.hold(500);
  await s.advance(900);
  reading = later<string>();
  await s.hold(500);
  await s.advance(100);
  await s.event('ptt.down');
  reading.resolve('zh-CN');
  await s.settle(20);
  const says = s.posts.filter(([p]) => p === 'POST /say');
  assert.deepEqual((says[1]?.[1] as { voice_timing: unknown }).voice_timing,
    { pressed_ms: t + 1400, released_ms: t + 1900, final_ms: t + 1900 });
});
