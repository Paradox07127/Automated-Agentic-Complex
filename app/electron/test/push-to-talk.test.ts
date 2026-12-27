// 按住说话 (src/common/push-to-talk.ts), on a fake clock, a fake platform helper
// and a fake agentd. Nothing here reaches a microphone, a hot key or a permission prompt.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PushToTalk, type Heard, type VoiceHint, type SharedVoicePress } from '../src/common/push-to-talk.ts';
import { err, type FakeAnswer, ok } from './fake-helper.ts';
import { i18n } from '../src/common/i18n.ts';
import { settle } from './wait.ts';

/** A hint as a phase; a download has none. */
function pushToTalkState(hint: VoiceHint | null): { phase: string; text?: string; error?: string } | null {
  if (hint === null) return { phase: 'idle' };
  switch (hint.kind) {
    case 'downloading': return null;
    case 'listening': return { phase: 'listening' };
    case 'sent': return { phase: 'sent', text: hint.text };
    case 'discarded': return { phase: 'error', error: hint.reason };
    case 'micDenied': return { phase: 'error', error: 'mic_denied' };
    case 'downloadAsk': case 'downloaded': case 'downloadFailed': return null;
  }
}

type Answer = FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>);
type Reply = { status: number; body: unknown };
type AgentdAnswer = Reply | (() => Reply | Promise<Reply>);

/** A promise settled from outside, for an answer that comes later. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { chat?: boolean; sharedVoice?: () => SharedVoicePress | null; name?: string; helper?: Record<string, Answer>; agentd?: Record<string, AgentdAnswer>; ops?: string[];
  platform?: 'mac' | 'windows'; senseVoice?: boolean; locale?: () => Promise<string>; frontWindow?: () => Promise<{ windowId: number; pid: number } | null>; savedHotkey?: () => unknown } = {}) {
  let clock = 1_800_000_000_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const requests: [string, Record<string, unknown>][] = [];
  /** The last abort signal sent with each op. */
  const signals = new Map<string, AbortSignal>();
  const posts: [string, unknown][] = [];
  /** The headers of each post, in `posts`' order. */
  const headers: (Record<string, string> | undefined)[] = [];
  const hints: (VoiceHint | null)[] = [];
  const her: string[] = [];
  const notices: string[] = [];
  /** Each `refused` port call: the key kept, or null. */
  const refusals: (string | null)[] = [];
  /** Esc's holds and releases, and the press of the one held. */
  const escape = { calls: [] as string[], pressed: null as (() => void) | null };
  /** The sessions mic.start opened and no mic.stop asked to close. */
  const micOpen = new Set<string>();
  const helper: Record<string, Answer> = {
    'ptt.register': ok({ registered: true }), 'ptt.unregister': ok({ unregistered: true }),
    'permissions.status': ok({ microphone: 'granted' }),
    'speech.model': ok({ state: 'ready', bytes: null, source: 'apple' }),
    'speech.fetch': (p) => ok({ session: p.session }),
    'mic.devices': ok({ devices: [{ id: 'm1', name: 'Mic', default: true }] }),
    'mic.start': (p) => ok({ session: p.session, locale: 'zh-CN' }),
    'mic.pause': (p) => ok({ paused: p.on }),
    'mic.stop': (p) => ok({ session: p.session, text: '  明天 下午\n三点 开会 ', duration_ms: 900 }),
    ...o.helper,
  };
  const agentd: Record<string, AgentdAnswer> = {
    'POST /speech/hold': { status: 200, body: {} },
    'POST /turn/cancel': { status: 202, body: { generation: 7 } },
    'POST /chat/prewarm': { status: 200, body: { ready: true } },
    'POST /say': { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } },
    ...o.agentd,
  };
  const ptt = new PushToTalk(o.name ?? 'control+option+space', {
    chatOn: () => o.chat !== false,
    helper: {
      hello: { ops: o.ops ?? Object.keys(helper) },
      request: async (op, params = {}, signal) => {
        requests.push([op, params]);
        if (signal) signals.set(op, signal);
        const a = helper[op];
        if (op === 'mic.stop') micOpen.delete(params.session as string);
        const answer = typeof a === 'function' ? await a(params) : a;
        if (op === 'mic.start' && answer.ok) micOpen.add(params.session as string);
        return answer;
      },
    },
    agentd: async (method, path, json, sent) => {
      posts.push([`${method} ${path}`, json]);
      if (path === '/speech/hold') her.push((json as { on: boolean }).on ? 'hold' : 'release');
      else if (path === '/turn/cancel') her.push('cancel');
      else if (path === '/say') her.push('say');
      headers.push(sent);
      const a = agentd[`${method} ${path}`]!;
      const r = typeof a === 'function' ? await a() : a;
      return { status: r.status, body: JSON.stringify(r.body) };
    },
    stopSpeech: (generation) => her.push(generation === undefined ? 'stop' : `stop:${generation}`),
    onHint: (h) => hints.push(h),
    locale: o.locale ?? (async () => 'zh-CN'),
    now: () => clock,
    after: (ms, fn) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    log: () => {},
    notify: (title) => notices.push(title),
    refused: (kept) => refusals.push(kept),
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
    platform: o.platform ?? 'mac',
    senseVoice: o.senseVoice ?? false,
    sharedVoice: o.sharedVoice ?? (() => null), frontWindow: o.frontWindow ?? (async () => null), micDevice: () => '',
    onDockEnd: () => {}, onRecording: () => {},
  });
  const s = {
    ptt, requests, signals, posts, headers, hints, her, notices, refusals, settle, escape, micOpen,
    now: () => clock,
    ops: () => requests.map(([op]) => op),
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

test('typing, Esc or losing the helper discards the held command, and the end of the collaboration ends the press', async () => {
  const calls: string[] = [];
  const s = setup({ name: 'right_option', sharedVoice: () => (action, cancelled) => { calls.push(action); ended = cancelled; } });
  let ended: (() => void) | undefined;
  await s.up();
  s.ptt.talk('down', null);
  ended!();
  s.ptt.talk('up', null);
  await s.event('ptt.down');
  await s.advance(180);
  await s.event('ptt.typed');
  await s.event('ptt.up');
  s.ptt.tap();
  s.escape.pressed?.();
  await s.event('ptt.down');
  await s.advance(190);
  s.ptt.helper(false);
  assert.deepEqual(calls, ['start', 'start', 'discard', 'start', 'discard', 'start', 'discard']);
  assert.deepEqual(s.posts, []);
  assert.equal(s.ptt.held, false);
});

test('with a helper that cannot record voice is off and no key is taken', async () => {
  const s = setup({ name: 'right_option', ops: ['ptt.register', 'ptt.unregister', 'permissions.status'] });
  await s.up();
  assert.deepEqual([s.ptt.voice, s.ops()], ['off', []]);
});

test('a release before the microphone opens leaves her turn running and releases any hold', async () => {
  for (const waiting of ['locale', 'hold']) {
    const locale = later<string>(), held = later<Reply>();
    const s = setup(waiting === 'locale' ? { locale: () => locale.promise } : { agentd: { 'POST /speech/hold': () => held.promise } });
    await s.up();
    await s.hold(waiting === 'locale' ? 500 : 50);
    locale.resolve('zh-CN');
    held.resolve({ status: 200, body: {} });
    await s.settle(20);
    assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('mic.stop'));
    assert.deepEqual(s.her, waiting === 'locale' ? [] : ['hold', 'stop', 'release']);
    assert.deepEqual(s.last(), { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.tooShort') });
    await s.advance(1500);
    assert.deepEqual(s.last(), { phase: 'idle' });
  }
});

test('a saved name another program holds keeps the old key recording and hands it back to config.json', async () => {
  let refuse = false;
  const s = setup({ savedHotkey: () => 'control+option+k', helper: { 'ptt.register': () => (refuse ? err('hotkey_taken') : ok({ registered: true })) } });
  await s.up();
  refuse = true;
  s.ptt.hotkeySaved('control+option+k');
  await s.settle(20);
  assert.equal(s.ptt.failedHotkey, 'control+option+k');
  assert.deepEqual([s.notices.length, s.refusals], [1, ['control+option+space']]);
  await s.hold(900);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
});

test('a register without an answer or a grant is asked again at the next sync, any other refusal only in the next run of the helper, with one notice', async () => {
  for (const [code, again, notices, refusals] of [['helper_timeout', 1, 0, 4], ['permission_denied', 1, 0, 2], ['hotkey_taken', 0, 1, 2]] as const) {
    const s = setup({ helper: { 'ptt.register': err(code) } });
    /** How often the key is asked for once `change` is taken up. */
    const asks = async (change: () => void) => {
      s.requests.length = 0;
      change();
      await s.settle(20);
      return s.ops().filter((op) => op === 'ptt.register').length;
    };
    await s.up();
    assert.deepEqual([await asks(() => s.ptt.agentd(true)), s.ptt.failedHotkey, s.ptt.failedCode], [again, 'control+option+space', code], code);
    await asks(() => s.ptt.helper(false));
    assert.equal(await asks(() => s.ptt.helper(true)), 1, code);
    assert.deepEqual([s.notices.length, s.refusals.length], [notices, refusals], code);
  }
});

test('a hold whose release never comes ends unsent: at the next press, or when a key saved meanwhile leaves the helper\'s key unknown', async () => {
  for (const end of ['press', 'save'] as const) {
    const s = setup({ helper: { 'ptt.register': (p) => (p.combo === 'control+option+k' ? err('helper_timeout') : ok({ registered: true })) } });
    await s.up();
    await s.event('ptt.down');
    await s.advance(900);
    assert.equal(s.micOpen.size, 1);
    if (end === 'press') await s.event('ptt.down');
    else s.ptt.hotkeySaved('control+option+k');
    await s.advance(900);
    await s.event('ptt.up');
    await s.advance(900);
    assert.deepEqual([s.micOpen.size, s.ptt.held, s.last()], [0, false, { phase: 'idle' }], end);
    assert.ok(!s.posts.some(([p]) => p === 'POST /say'), end);
  }
});

test('a hold sends the window in front at its press, though another came to the front before the release', async () => {
  let front = { windowId: 77, pid: 501 };
  const s = setup({ frontWindow: async () => front });
  await s.up();
  await s.event('ptt.down');
  front = { windowId: 90, pid: 600 };
  await s.advance(900);
  await s.event('ptt.up');
  const said = s.posts.find(([p]) => p === 'POST /say')?.[1] as { text: string; look_window: unknown };
  assert.deepEqual([said.text, said.look_window], ['明天下午三点开会', { window_id: 77, pid: 501 }]);
});

test('按一下说话: a voice too quiet for the helper\'s level still sends the words it recognised', async () => {
  const s = setup();
  await s.up();
  s.ptt.tap();
  await s.advance(1400);
  const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
  await s.event('speech.started', { session });
  await s.event('mic.silence', { session, heard: false });
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
});

test('按一下说话: a tap records at once, holds Esc, and silence after speech sends it', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  s.ptt.tap();
  await s.advance(1400);
  const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
  assert.deepEqual([s.escape.calls, s.ptt.held, s.last()?.phase], [['hold'], true, 'listening']);
  await s.event('mic.silence', { session: 'other', heard: true });
  assert.ok(!s.ops().includes('mic.stop'), 'another session\'s');
  await s.event('mic.silence', { session, heard: true });
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  assert.deepEqual([s.escape.calls, s.ptt.held, s.last()], [['hold', 'release'], false, { phase: 'sent', text: '明天下午三点开会' }]);
});

const fakePage = () => Object.assign(new EventEmitter(), { isDestroyed: () => false });

/** Down and up at once on 说话. */
function click(s: ReturnType<typeof setup>): void {
  s.ptt.talk('down', null);
  s.ptt.talk('up', null);
}

test('a button on a page let go within 0.3 s listens on: silence, another press or two minutes send what was heard', async () => {
  const ends: Record<string, (s: ReturnType<typeof setup>, session: unknown) => unknown> = {
    silence: (s, session) => s.event('mic.silence', { session, heard: true }),
    'another press': (s) => click(s),
    'two minutes': (s) => s.advance(120_000),
  };
  for (const [why, end] of Object.entries(ends)) {
    const s = setup();
    await s.up();
    click(s);
    await s.advance(5000);
    const { session, end_silence_ms: silence } = s.requests.find(([op]) => op === 'mic.start')![1];
    assert.deepEqual([s.micOpen.size, s.escape.calls, typeof silence], [1, ['hold'], 'number'], why);
    await end(s, session);
    await s.settle(20);
    assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1, why);
    assert.deepEqual([s.micOpen.size, s.ptt.held, s.escape.calls], [0, false, ['hold', 'release']], why);
  }
});

test('a button held down records through a pause and ends at its release, or after two minutes', async () => {
  for (const wait of [900, 120_000]) {
    const s = setup();
    await s.up();
    s.ptt.talk('down', null);
    await s.advance(300);
    await s.event('mic.silence', { session: s.requests.find(([op]) => op === 'mic.start')![1].session, heard: true });
    assert.equal(s.micOpen.size, 1);
    await s.advance(wait);
    s.ptt.talk('up', null);
    await s.settle(20);
    assert.deepEqual([s.posts.filter(([p]) => p === 'POST /say').length, s.micOpen.size, s.escape.calls], [1, 0, []]);
  }
});

test('Esc while an input box listens drops the words without an error', async () => {
  const s = setup();
  await s.up();
  const heard = s.ptt.dictate('down', null);
  void s.ptt.dictate('up', null);
  await s.advance(2000);
  s.escape.pressed!();
  assert.deepEqual(await answered(heard), { text: '' });
  assert.equal(s.micOpen.size, 0);
});

test('the collaboration bar\'s own button brings its words to the bar, by the same rule', async () => {
  const s = setup(), calls: string[] = [], share: SharedVoicePress = (action) => calls.push(action);
  await s.up();
  s.ptt.button('down', null, { share });
  s.ptt.button('up', null, { share });
  await s.advance(2000);
  assert.deepEqual(calls, ['start']);
  s.ptt.button('down', null, { share });
  s.ptt.button('up', null, { share });
  s.ptt.button('down', null, { share });
  await s.advance(900);
  s.ptt.button('up', null, { share });
  assert.deepEqual([calls, s.posts], [['start', 'stop', 'start', 'stop'], []]);
});

const hint = (key: 'tooShort' | 'nothingHeard' | 'notSent' | 'micLost' | 'unavailable' | 'busy' | 'stopped') =>
  i18n.t(`appCommon:pushToTalk.hint.${key}`);

test('a recording ended by anything but the user\'s release closes the microphone at once and sends nothing', async () => {
  type S = ReturnType<typeof setup>;
  const start = { hold: (s: S) => s.event('ptt.down'), talk: async (s: S) => s.ptt.talk('down', null), tap: async (s: S) => s.ptt.tap(),
    click: async (s: S) => click(s) };
  const ends: [string, (keyof typeof start)[], (s: S, session: unknown) => unknown, string | null][] = [
    ['Esc', ['tap', 'click'], (s) => s.escape.pressed!(), null],
    ['no speech', ['tap', 'click'], (s, session) => s.event('mic.silence', { session, heard: false }), hint('nothingHeard')],
    ['microphone gone', ['hold', 'talk', 'tap'], (s, session) => s.event('mic.lost', { session }), hint('micLost')],
    ['voice off', ['hold', 'talk', 'tap'], (s) => s.ptt.agentd(false), null],
  ];
  for (const [why, ways, end, shown] of ends) {
    for (const way of ways) {
      const s = setup(), at = `${way}: ${why}`;
      await s.up();
      await start[way](s);
      await s.advance(900);
      const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
      await end(s, session);
      await s.settle(20);
      if (way === 'hold') await s.event('ptt.up');
      assert.deepEqual(s.requests.filter(([op]) => op === 'mic.stop').map(([, p]) => p), [{ session, discard: true }], at);
      assert.deepEqual(s.last(), shown === null ? { phase: 'idle' } : { phase: 'error', error: shown }, at);
      assert.deepEqual([s.micOpen.size, s.ptt.held], [0, false], at);
      if (way === 'tap' || way === 'click') assert.deepEqual(s.escape.calls, ['hold', 'release'], at);
      await s.advance(2000);
      assert.ok(!s.posts.some(([p]) => p === 'POST /say'), at);
    }
  }
  // Ended before the microphone opened, it opens none.
  const locale = later<string>();
  const before = setup({ locale: () => locale.promise });
  await before.up();
  before.ptt.tap();
  await before.settle(20);
  before.escape.pressed!();
  locale.resolve('zh-CN');
  await before.settle(20);
  assert.deepEqual([before.ops().includes('mic.start'), before.last(), before.escape.calls], [false, { phase: 'idle' }, ['hold', 'release']]);
});

test('the microphone opens once agentd holds her voice, and without its answer after 100 ms', async () => {
  for (const answers of [true, false]) {
    const held = later<Reply>();
    const s = setup({ agentd: { 'POST /speech/hold': () => held.promise } });
    await s.up();
    await s.event('ptt.down');
    await s.advance(99);
    assert.deepEqual([s.her, s.ops().includes('mic.start')], [['hold'], false]);
    if (answers) held.resolve({ status: 200, body: {} });
    await s.advance(answers ? 0 : 1);
    assert.deepEqual([s.her, s.ops().includes('mic.start')], [answers ? ['hold', 'stop'] : ['hold'], true]);
  }
});

test('a release while the microphone starts records nothing more and stops it once it runs; a press again before that keeps it going', async () => {
  let started = later<FakeAnswer>();
  const s = setup({ helper: { 'mic.start': () => started.promise } });
  await s.up();
  await s.hold(500);
  const { session } = s.requests.find(([op]) => op === 'mic.start')![1];
  assert.deepEqual(s.requests.at(-1), ['mic.pause', { session, on: true }]);
  started.resolve(ok({ session: 's', locale: 'zh-CN' }));
  await s.settle(20);
  assert.ok(s.ops().includes('mic.stop'), 'stopped as soon as it started');
  assert.equal(s.posts.at(-1)![0], 'POST /say');

  started = later<FakeAnswer>();
  const again = setup({ helper: { 'mic.start': () => started.promise } });
  await again.up();
  await again.hold(300);
  await again.event('ptt.down');
  started.resolve(ok({ session: 's', locale: 'zh-CN' }));
  await again.settle(20);
  assert.ok(!again.ops().includes('mic.stop'), 'held again');
  assert.deepEqual(again.requests.filter(([op]) => op === 'mic.pause').map(([, p]) => p.on), [true, false]);
  assert.equal(again.last()?.phase, 'listening');
});

test('a helper that exits while recording ends it: nothing sent, the hint says so', async () => {
  for (const way of ['hold', 'talk', 'tap']) {
    const s = setup({ helper: { 'mic.stop': err('helper_exited') } });
    await s.up();
    if (way === 'hold') await s.event('ptt.down');
    else if (way === 'talk') s.ptt.talk('down', null);
    else s.ptt.tap();
    await s.advance(800);
    s.ptt.helper(false);
    await s.settle(20);
    assert.ok(!s.posts.some(([p]) => p === 'POST /say'), way);
    assert.deepEqual([s.ptt.held, s.last()], [false, { phase: 'error', error: i18n.t('appCommon:pushToTalk.hint.recognitionFailed') }], way);
  }
});

test('a /say whose connection drops is sent once more with the same Idempotency-Key, so agentd takes the line once', async () => {
  let tries = 0;
  const s = setup({ agentd: { 'POST /say': () => {
    tries += 1;
    if (tries === 1) throw new Error('socket hang up');
    return { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } };
  } } });
  await s.up();
  await s.hold(800);
  const [first, second, ...more] = s.posts.flatMap(([p], i) => (p === 'POST /say' ? [s.headers[i]!['Idempotency-Key']] : []));
  assert.ok(first);
  assert.deepEqual([second, more, s.last()?.phase], [first, [], 'sent']);
});

const MISSING = ok({ state: 'missing', bytes: 239_549_735, source: 'huggingface.co' });
const ASK: VoiceHint = { kind: 'downloadAsk', bytes: 239_549_735, source: 'huggingface.co' };

test('a missing model asks before it downloads: no mic.start, and the ask stays past the release until the user acts', async () => {
  const s = setup({ helper: { 'speech.model': MISSING } });
  await s.up();
  await s.event('ptt.down');
  assert.ok(!s.ops().includes('mic.start') && !s.ops().includes('speech.fetch'));
  assert.deepEqual(s.hints.at(-1), ASK);
  await s.advance(800);
  await s.event('ptt.up');
  await s.advance(60_000);
  assert.deepEqual(s.hints.at(-1), ASK, 'neither the release nor time takes the ask away');
  assert.ok(!s.ops().includes('mic.stop') && !s.posts.some(([p]) => p === 'POST /say'));
});

test('voice turned off during the download cancels it: neither its progress nor its answer shows a card', async () => {
  const fetched = later<FakeAnswer>();
  const s = setup({ helper: { 'speech.model': MISSING, 'speech.fetch': () => fetched.promise } });
  await s.up();
  await s.hold(800);
  void s.ptt.download();
  await s.settle(20);
  const session = s.requests.find(([op]) => op === 'speech.fetch')![1].session;
  assert.equal(s.hints.at(-1)?.kind, 'downloading');
  s.ptt.agentd(false);
  assert.equal(s.signals.get('speech.fetch')?.aborted, true);
  await s.event('speech.download', { session, fraction: 0.5, completed: 1, total: 2 });
  fetched.resolve(err('cancelled'));
  await s.settle(20);
  assert.equal(s.hints.at(-1), null);
});

/** agentd's answer about the recognition model. */
const model = (state: string, done: number | null = null) => ({ status: 200, body: { state, fraction: null, bytes_done: done, bytes_total: 200, reason: null } });
const senseVoiceModel = (download: AgentdAnswer, poll: AgentdAnswer) => setup({ senseVoice: true, helper: { 'speech.model': MISSING },
  agentd: { 'POST /recognizer/model/download': download, 'GET /recognizer/model': poll, 'POST /recognizer/model/cancel': model('absent') } });

test('agentd downloads the model of SenseVoice: its progress shows, a failure offers another try, and voice off cancels it', async () => {
  const states = [model('downloading', 50), model('failed'), model('verifying'), model('ready', 200), model('downloading', 50)];
  const s = senseVoiceModel(model('downloading', 0), () => states.shift()!);
  await s.up();
  await s.hold(800);
  void s.ptt.download();
  await s.settle(20);
  await s.advance(500);
  assert.deepEqual(s.hints.at(-1), { kind: 'downloading', fraction: 0.25, receivedMB: 50 / 1e6, totalMB: 200 / 1e6 });
  await s.advance(500);
  assert.equal(s.hints.at(-1)?.kind, 'downloadFailed');
  void s.ptt.download();
  await s.settle(20);
  await s.advance(500);
  assert.equal(s.hints.at(-1)?.kind, 'downloading');
  await s.advance(500);
  assert.equal(s.hints.at(-1)?.kind, 'downloaded');
  assert.ok(!s.ops().includes('speech.fetch'));

  const off = senseVoiceModel(model('downloading', 0), model('downloading', 50));
  await off.up();
  await off.hold(800);
  void off.ptt.download();
  await off.settle(20);
  off.ptt.agentd(false);
  await off.advance(500);
  assert.equal(off.hints.at(-1), null);
  assert.equal(off.posts.at(-1)?.[0], 'POST /recognizer/model/cancel');
});

test('a model download that fails for a full disk says so on its card, not to check the network', async () => {
  const says = { disk_space: i18n.t('appCommon:cards.base.failures.disk_space'), 'download:model.onnx': i18n.t('appCommon:pushToTalk.fetchFailed.download_failed') };
  for (const [why, reason] of Object.entries(says)) {
    const failed = model('failed');
    const s = senseVoiceModel({ ...failed, body: { ...failed.body, reason: why } }, failed);
    await s.up();
    await s.hold(800);
    await s.ptt.download();
    assert.deepEqual(s.hints.at(-1), { kind: 'downloadFailed', reason });
  }
});

/** What a press did to her: `hold`, `release` and `cancel` as agentd got them, `stop` as the avatar did. */
const toHer = (s: ReturnType<typeof setup>) => s.her.join(' ');

test('a press silences her once the microphone can open, and only speech or a short press ends her turn', async () => {
  type S = ReturnType<typeof setup>;
  const start = (s: S) => s.requests.find(([op]) => op === 'mic.start')![1].session;
  const unheard = { 'mic.stop': ok({ text: ' ' }) }, held = 'hold stop release', cancelled = 'stop cancel stop:7';
  const cases: [string, Parameters<typeof setup>[0], (s: S) => Promise<void>, string][] = [
    ['denied', { helper: { 'permissions.status': ok({ microphone: 'denied' }) } }, (s) => s.hold(900), ''],
    ['model missing', { helper: { 'speech.model': MISSING } }, (s) => s.hold(900), ''],
    ['no input', { helper: { 'mic.devices': ok({ devices: [] }) } }, (s) => s.hold(900), ''],
    ['the microphone fails', { helper: { 'mic.start': err('mic_busy') } }, (s) => s.hold(900), held],
    ['nothing said', { helper: unheard }, (s) => s.hold(900), held],
    ['agentd refuses the hold', { helper: unheard, agentd: { 'POST /speech/hold': { status: 500, body: {} } } }, (s) => s.hold(900), `hold ${cancelled}`],
    ['a shortcut', { name: 'right_option' }, async (s) => {
      await s.event('ptt.down');
      await s.advance(150);
      await s.event('ptt.typed');
      assert.deepEqual([s.micOpen.size, s.last()], [0, { phase: 'idle' }]);
      await s.advance(800);
      await s.event('ptt.up');
    }, held],
    ['a long silence', { helper: unheard }, async (s) => {
      await s.event('ptt.down');
      await s.advance(4000);
      await s.event('ptt.up');
      await s.advance(9000);
    }, 'hold stop hold release'],
    ['the helper goes', { helper: { 'mic.stop': err('helper_exited') } }, async (s) => {
      await s.event('ptt.down');
      await s.advance(900);
      s.ptt.helper(false);
      await s.settle(20);
    }, held],
    ['spoken', {}, async (s) => {
      await s.event('ptt.down');
      await s.event('speech.started', { session: start(s), began_at: s.now() / 1000 });
      assert.equal(toHer(s), `hold stop ${cancelled}`);
      await s.advance(9000);
      await s.event('ptt.up');
    }, `hold stop ${cancelled} say`],
    ['her own last words recorded while agentd was slow to hold her', { helper: unheard }, async (s) => {
      const began = s.now() - 1;
      await s.event('ptt.down');
      await s.event('speech.started', { session: start(s), began_at: began / 1000 });
      await s.advance(900);
      await s.event('ptt.up');
    }, held],
    ['spoken, by a helper that tells no speech', {}, (s) => s.hold(900), `hold stop ${cancelled} say`],
    ['a short press of right Option alone', { name: 'right_option' }, (s) => s.hold(100), cancelled],
    ['a short press of a combination', { helper: unheard }, (s) => s.hold(100), `hold stop ${cancelled}`],
    ['Esc while a tap listens', {}, async (s) => {
      s.ptt.tap();
      await s.advance(900);
      s.escape.pressed!();
      await s.settle(20);
    }, `hold stop ${cancelled}`],
  ];
  for (const [name, o, act, want] of cases) {
    const s = setup(o);
    await s.up();
    await act(s);
    assert.equal(toHer(s), want, name);
  }
});

/** A dictation's answer once what is queued has run; 'pending' while none came. */
type Setup = ReturnType<typeof setup>;

async function answered(heard: Promise<Heard>): Promise<Heard | 'pending'> {
  await settle(20);
  return Promise.race([heard, Promise.resolve('pending' as const)]);
}

test('a press whose page closes, loads again or crashes ends as cancelled: the microphone closes unsent and a later release sends nothing', async () => {
  for (const [name, args] of [['destroyed', []], ['did-start-navigation', [{ isMainFrame: true, isSameDocument: false }]], ['render-process-gone', []]] as const) {
    for (const way of ['talk', 'dictate'] as const) for (const opened of [true, false]) {
      const opening = later<FakeAnswer>(), at = `${way}: ${name}, microphone ${opened ? 'open' : 'starting'}`;
      const s = setup(opened ? {} : { helper: { 'mic.start': () => opening.promise } });
      await s.up();
      const page = fakePage();
      const heard = way === 'dictate' ? s.ptt.dictate('down', page) : null;
      if (way === 'talk') s.ptt.talk('down', page);
      await s.advance(900);
      page.emit(name, ...args);
      opening.resolve(ok({ session: 'ptt-1', locale: 'zh-CN' }));
      await s.settle(20);
      assert.deepEqual([s.micOpen.size, s.ptt.held], [0, false], at);
      if (heard) assert.deepEqual(await answered(heard), { why: hint('stopped') }, at);
      s.ptt.talk('up', page);
      void s.ptt.dictate('up', page);
      await s.advance(900);
      assert.ok(!s.posts.some(([q]) => q === 'POST /say'), at);
    }
  }
});

test('a key being unregistered can no longer start a recording without a release', async () => {
  for (const reason of ['record key', 'voice off', 'clear key', 'restart']) {
    const unregistered = later<FakeAnswer>();
    const s = setup({ helper: { 'ptt.unregister': () => unregistered.promise } });
    await s.up();
    if (reason === 'record key') s.ptt.pause(true);
    else if (reason === 'clear key') s.ptt.hotkeySaved('');
    else s.ptt.agentd(false);
    await s.settle(20);
    if (reason === 'restart') s.ptt.agentd(true);
    await s.event('ptt.down');
    unregistered.resolve(ok({ unregistered: true }));
    await s.advance(900);
    assert.deepEqual([s.ptt.held, s.ops().includes('mic.start'), s.posts], [false, false, []], reason);
    s.ptt.pause(false);
    s.ptt.agentd(true);
    if (reason === 'clear key') s.ptt.hotkeySaved('control+option+space');
    await s.settle(20);
    await s.hold(900);
    assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1, reason);
  }
});

test('a cancelled transcript never reaches chat, even when recognition finishes after Esc or shutdown', async () => {
  for (const end of ['dictate', 'talk', 'page', 'voice']) {
    const late = later<FakeAnswer>(), page = fakePage(), s = setup({ helper: { 'mic.stop': () => late.promise } });
    await s.up();
    const heard = end === 'dictate' ? s.ptt.dictate('down', page) : null;
    if (heard) void s.ptt.dictate('up', page);
    else if (end === 'page') s.ptt.talk('down', page);
    else s.ptt.tap();
    await s.advance(900);
    if (end === 'page') {
      s.ptt.talk('up', page);
      page.emit('destroyed');
    } else {
      await s.event('mic.silence', { session: s.requests.find(([op]) => op === 'mic.start')![1].session, heard: true });
      if (end === 'voice') s.ptt.agentd(false);
      else s.escape.pressed!();
    }
    late.resolve(ok({ text: 'cancelled' }));
    await s.advance(900);
    if (heard) assert.deepEqual(await answered(heard), { text: '' });
    assert.deepEqual([s.micOpen.size, s.ptt.held, s.posts.some(([p]) => p === 'POST /say')], [0, false, false], end);
  }
});

test('words already spoken are sent, or said to be unsent, when agentd, the helper or the hot key goes before /say', async () => {
  const unsent = [{ kind: 'discarded', reason: '消息未发送' }], sent = [{ kind: 'sent', text: '明天下午三点开会' }];
  for (const [during, change, says, hints] of [
    ['recognition', (s: Setup) => s.ptt.agentd(false), 0, unsent],
    ['recognition', (s: Setup) => s.ptt.hotkeySaved('control+option+j'), 1, sent],
    ['barge-in', (s: Setup) => s.ptt.agentd(false), 0, unsent],
    ['barge-in', (s: Setup) => s.ptt.helper(false), 1, sent],
    ['say', (s: Setup) => s.ptt.agentd(false), 1, unsent],
  ] as const) {
    const heard = later<FakeAnswer>(), cancelled = later<Reply>(), said = later<Reply>();
    const s = setup({ helper: during === 'recognition' ? { 'mic.stop': () => heard.promise } : {},
      agentd: { ...(during === 'barge-in' && { 'POST /turn/cancel': () => cancelled.promise }), ...(during === 'say' && { 'POST /say': () => said.promise }) } });
    await s.up();
    await s.hold(900);
    s.hints.length = 0;
    change(s);
    await s.settle(20);
    heard.resolve(ok({ text: '明天下午三点开会' }));
    cancelled.resolve({ status: 202, body: { generation: 7 } });
    said.resolve({ status: 0, body: '' } as unknown as Reply);
    await s.advance(900);
    assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, says, `${during}: /say`);
    assert.deepEqual(s.hints.filter((h) => h !== null), hints, during);
  }
});

test('a restart while the front window is pending drops the old words and leaves the new destination alone', async () => {
  const front = later<null>(), live: string[] = [];
  let shared: SharedVoicePress | null = null;
  const s = setup({ frontWindow: () => front.promise, sharedVoice: () => shared });
  await s.up();
  await s.hold(900);
  s.ptt.agentd(false);
  shared = (action) => live.push(action);
  await s.up();
  await s.event('ptt.down');
  front.resolve(null);
  await s.advance(900);
  await s.event('ptt.up');
  assert.deepEqual([live, s.posts.some(([p]) => p === 'POST /say')], [['start', 'stop'], false]);
});

test('a chat take shows one listening hint and warms the chat once as it records, at most every 30 s', async () => {
  const s = setup();
  const warmed = () => s.posts.filter(([p]) => p === 'POST /chat/prewarm').length;
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual([s.micOpen.size, warmed(), s.hints.filter((h) => h?.kind === 'listening').length], [1, 1, 1]);
  await s.advance(900);
  await s.event('ptt.up');
  await s.hold(900);
  assert.equal(warmed(), 1);
  await s.advance(30_000);
  await s.hold(900);
  assert.equal(warmed(), 2);
});

test('a chat take asks for no level events, whose readings it draws nowhere', async () => {
  const s = setup();
  await s.up();
  await s.hold(900);
  assert.equal('level_events' in s.requests.find(([op]) => op === 'mic.start')![1], false);
});

test('the microphone inside an input box answers the box once, with the words or why there are none, sends nothing, and shows only the cards with buttons', async () => {
  const start = (key: 'mic_busy' | 'locale_unsupported') => i18n.t(`appCommon:pushToTalk.startFailed.${key}`);
  const words = (key: 'micDenied' | 'micAllowed' | 'modelNeeded' | 'notStarted' | 'recognitionFailed') => i18n.t(`appCommon:pushToTalk.hint.${key}`);
  const ends: [Record<string, Answer>, Heard, VoiceHint[]][] = [
    [{}, { text: '明天下午三点开会' }, []],
    [{ 'mic.stop': ok({ text: '长'.repeat(8001) }) }, { text: '长'.repeat(8001) }, []],
    [{ 'permissions.status': ok({ microphone: 'denied' }) }, { why: words('micDenied') }, [{ kind: 'micDenied' }]],
    [{ 'permissions.status': ok({ microphone: 'notDetermined' }), 'permissions.request': ok({ state: 'granted' }) }, { why: words('micAllowed') }, []],
    [{ 'permissions.status': err('helper_timeout') }, { why: words('notStarted') }, []],
    [{ 'speech.model': MISSING }, { why: words('modelNeeded') }, [ASK]],
    [{ 'speech.model': ok({ state: 'unsupported', bytes: null, source: 'apple' }) }, { why: start('locale_unsupported') }, []],
    [{ 'mic.start': err('mic_busy') }, { why: start('mic_busy') }, []],
    [{ 'mic.stop': err('helper_timeout') }, { why: words('recognitionFailed') }, []],
    [{ 'mic.stop': ok({ text: ' ' }) }, { why: hint('nothingHeard') }, []],
  ];
  for (const [helper, answer, cards] of ends) {
    const s = setup({ helper, chat: false, sharedVoice: () => () => assert.fail('taken by the collaboration bar'), frontWindow: () => assert.fail('read the window in front') });
    const at = JSON.stringify(helper).slice(0, 90);
    await s.up();
    const heard = s.ptt.dictate('down', null);
    await s.advance(900);
    void s.ptt.dictate('up', null);
    await s.advance(900);
    assert.deepEqual([await answered(heard), s.hints.filter((h) => h !== null)], [answer, cards], at);
    assert.deepEqual([s.micOpen.size, s.ptt.speaking, s.posts.some(([p]) => p === 'POST /say' || p === 'POST /chat/prewarm')], [0, false, false], at);
  }
});

test('a dictation neither ends another recording nor is ended by the hover button', async () => {
  const s = setup(), box = fakePage(), dock = fakePage();
  await s.up();
  await s.event('ptt.down');
  assert.deepEqual(await answered(s.ptt.dictate('down', box)), { why: hint('busy') });
  void s.ptt.dictate('up', box);
  await s.advance(900);
  assert.equal(s.micOpen.size, 1);
  await s.event('ptt.up');
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
  await s.settle(20);
  const heard = s.ptt.dictate('down', box);
  await s.advance(900);
  s.ptt.talk('down', dock);
  s.ptt.talk('up', dock);
  assert.equal(await answered(heard), 'pending');
  void s.ptt.dictate('up', box);
  assert.deepEqual(await answered(heard), { text: '明天下午三点开会' });
});

test('with SenseVoice, which hears every language, a press waits for no language and its words are always sent', async () => {
  const s = setup({ senseVoice: true, locale: () => assert.fail('read the language') });
  await s.up();
  s.ptt.refreshLocale();
  await s.hold(500);
  assert.equal(s.posts.filter(([p]) => p === 'POST /say').length, 1);
});

test('words heard in a language the press turns out not to be in are not sent', async () => {
  let reading: Promise<string> = Promise.resolve('zh-CN');
  const s = setup({ locale: () => reading });
  const says = () => s.posts.filter(([p]) => p === 'POST /say').length;
  await s.up();
  await s.hold(500);
  await s.advance(900);
  for (const [locale, sent, last] of [['zh-CN', 2, 'sent'], ['en-US', 2, 'error']] as const) {
    const slow = later<string>();
    reading = slow.promise;
    await s.event('ptt.down');
    await s.advance(200);
    assert.equal(s.micOpen.size, 1, 'opened in the language read last');
    await s.advance(300);
    await s.event('ptt.up');
    slow.resolve(locale);
    await s.settle(20);
    assert.deepEqual([says(), s.last()?.phase], [sent, last], locale);
  }
});
