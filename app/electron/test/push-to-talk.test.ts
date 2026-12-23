// 按住说话 (src/common/push-to-talk.ts), on a fake clock, a fake platform helper
// and a fake agentd. Nothing here reaches a microphone, a hot key or a permission prompt.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PushToTalk, type VoiceHint, type SharedVoicePress } from '../src/common/push-to-talk.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { i18n } from '../src/common/i18n.ts';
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
type AgentdAnswer = { status: number; body: unknown } | (() => { status: number; body: unknown });

/** A promise settled from outside, for an answer that comes later. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(o: { sharedVoice?: () => SharedVoicePress | null; name?: string; helper?: Record<string, Answer>; agentd?: Record<string, AgentdAnswer>; ops?: string[];
  locale?: () => Promise<string>; frontWindow?: () => Promise<{ windowId: number; pid: number } | null>; savedHotkey?: () => unknown } = {}) {
  let clock = 1_800_000_000_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const requests: [string, Record<string, unknown>][] = [];
  /** The last abort signal sent with each op. */
  const signals = new Map<string, AbortSignal>();
  const posts: [string, unknown][] = [];
  /** The headers of each post, in `posts`' order. */
  const headers: (Record<string, string> | undefined)[] = [];
  const hints: (VoiceHint | null)[] = [];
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
    'mic.start': (p) => ok({ session: p.session, locale: 'zh-CN', sample_rate: 48000 }),
    'mic.stop': (p) => ok({ session: p.session, text: '  明天 下午\n三点 开会 ', duration_ms: 900 }),
    ...o.helper,
  };
  const agentd: Record<string, AgentdAnswer> = {
    'POST /turn/cancel': { status: 202, body: { generation: 7 } },
    'POST /chat/prewarm': { status: 200, body: { ready: true } },
    'POST /say': { status: 202, body: { line_id: 'l1', trace_id: 't1', generation: 8 } },
    ...o.agentd,
  };
  const ptt = new PushToTalk(o.name ?? 'control+option+space', {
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
      headers.push(sent);
      const a = agentd[`${method} ${path}`]!;
      const r = typeof a === 'function' ? a() : a;
      return { status: r.status, body: JSON.stringify(r.body) };
    },
    stopSpeech: () => {},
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
    platform: 'mac',
    sharedVoice: o.sharedVoice ?? (() => null), frontWindow: o.frontWindow ?? (async () => null), micDevice: () => '',
    onDockEnd: () => {}, onAvailability: () => {}, onTrial: () => {},
  });
  const s = {
    ptt, requests, signals, posts, headers, hints, notices, refusals, settle, escape, micOpen,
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

test('with a helper that cannot record, as the Mac one below macOS 26, voice is off and no key is taken', async () => {
  const s = setup({ name: 'right_option', ops: ['ptt.register', 'ptt.unregister', 'permissions.status'] });
  await s.up();
  assert.deepEqual([s.ptt.voice, s.ptt.canShare, s.ops()], ['off', false, []]);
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
  assert.deepEqual([s.escape.calls, s.ptt.held, s.last()], [['hold', 'release'], false, { phase: 'sent', partial: '明天下午三点开会' }]);
});

const hint = (key: 'tooShort' | 'nothingHeard' | 'notSent' | 'micLost' | 'micSilent' | 'unavailable' | 'busy' | 'stopped') =>
  i18n.t(`appCommon:pushToTalk.hint.${key}`);

test('a recording ended by anything but the user\'s release closes the microphone at once and sends nothing', async () => {
  type S = ReturnType<typeof setup>;
  const start = { hold: (s: S) => s.event('ptt.down'), talk: async (s: S) => { void s.ptt.talk('start'); }, tap: async (s: S) => s.ptt.tap() };
  const ends: [string, (keyof typeof start)[], (s: S, session: unknown) => unknown, string | null][] = [
    ['Esc', ['tap'], (s) => s.escape.pressed!(), null],
    ['no speech', ['tap'], (s, session) => s.event('mic.silence', { session, heard: false }), hint('nothingHeard')],
    ['microphone gone', ['hold', 'tap'], (s, session) => s.event('mic.lost', { session }), hint('micLost')],
    ['microphone silent', ['hold', 'talk'], (s, session) => s.event('mic.silence', { session, heard: true }), hint('micSilent')],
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
      if (way === 'tap') assert.deepEqual(s.escape.calls, ['hold', 'release'], at);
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

test('a helper that exits while recording ends it: nothing sent, the hint says so', async () => {
  for (const way of ['hold', 'talk', 'tap']) {
    const s = setup({ helper: { 'mic.stop': err('helper_exited') } });
    await s.up();
    if (way === 'hold') await s.event('ptt.down');
    else if (way === 'talk') void s.ptt.talk('start');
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

test('a key typed while right Option records drops the recording and its hint at once', async () => {
  const s = setup({ name: 'right_option' });
  await s.up();
  await s.event('ptt.down');
  await s.advance(150);
  await s.event('ptt.typed');
  await s.advance(800);
  await s.event('ptt.up');
  assert.deepEqual([s.micOpen.size, s.last()], [0, { phase: 'idle' }]);
  assert.ok(!s.posts.some(([p]) => p === 'POST /say'));
});

/** A talk call's answer once what is queued has run; 'pending' while none came. */
async function answered(told: Promise<string | null>): Promise<string | null | 'pending'> {
  let why: string | null | 'pending' = 'pending';
  void told.then((w) => { why = w; });
  await settle(20);
  return why;
}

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
          a.refused = why === hint('busy') || why === hint('unavailable');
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

test('a 说话 press whose page closes, loads again or crashes ends as cancelled: the microphone closes unsent and a later release sends nothing', async () => {
  for (const [name, args] of [['destroyed', []], ['did-start-navigation', [{ isMainFrame: true, isSameDocument: false }]], ['render-process-gone', []]] as const) {
    for (const opened of [true, false]) {
      const opening = later<FakeAnswer>(), at = `${name}, microphone ${opened ? 'open' : 'starting'}`;
      const s = setup(opened ? {} : { helper: { 'mic.start': () => opening.promise } });
      await s.up();
      const page = Object.assign(new EventEmitter(), { isDestroyed: () => false });
      const start = s.ptt.talkFrom('start', page);
      await s.advance(900);
      page.emit(name, ...args);
      opening.resolve(ok({ session: 'ptt-1', locale: 'zh-CN', sample_rate: 48000 }));
      await s.settle(20);
      assert.deepEqual([await answered(start), s.micOpen.size, s.ptt.held], [hint('stopped'), 0, false], at);
      assert.equal(await answered(s.ptt.talk('stop')), null, at);
      await s.advance(900);
      assert.ok(!s.posts.some(([q]) => q === 'POST /say'), at);
    }
  }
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

test('a download ask that comes while a press records leaves the recording shown', async () => {
  const s = setup();
  await s.up();
  void s.ptt.talk('start');
  await s.advance(900);
  assert.equal(s.last()?.phase, 'listening');
  s.ptt.offerModel('ja-JP', { bytes: 1, source: 'synthetic' });
  assert.equal(s.last()?.phase, 'listening', 'the microphone is open: its hint stays');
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
