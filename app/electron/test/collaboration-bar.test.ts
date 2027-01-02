// The collaboration bar's rules over the Recorder it shares with 按住说话, on a fake helper, agentd and clock: what is recorded,
// when the user's words go out, and when the microphone opens by itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentdReply } from '../src/common/screen-context.ts';
import { i18n } from '../src/common/i18n.ts';
import { Recorder, type TakeSink } from '../src/common/recorder.ts';
import { Bar } from '../src/main/stream/bar.ts';
import type { BarView } from '../../../protocol/ui-bridge/collaboration.mts';
import type { CollaborationState } from '../../../protocol/ui-bridge/desktop.mts';
import { err, type FakeAnswer, ok } from './fake-helper.ts';
import { settle } from './wait.ts';

const ON: CollaborationState = { on: true, scope: 'window', phase: 'sharing', receiving: true, pending: 0, ended: null };
const said = (key: string) => i18n.t(`appMain:collaboration.${key}` as 'appMain:collaboration.sent');

function setup(o: { helper?: Record<string, () => FakeAnswer | Promise<FakeAnswer>>; always?: boolean; echo?: boolean; downloading?: boolean; text?: string } = {}) {
  let clock = 100_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const posts: Record<string, unknown>[] = [], requests: { op: string; data: Record<string, unknown> }[] = [], offered: string[] = [], opened: string[] = [];
  const s = {
    posts, requests, offered, opened, view: null as BarView | null, always: o.always ?? false, echo: o.echo ?? true, may: true, handsBack: true, checked: Infinity, onCheck: () => {}, keyboard: false, yields: 0, ends: 0, hears: '最终文字',
    reply: (_phase: string): AgentdReply | Promise<AgentdReply> => ({ status: 200, body: {} }),
    phases: () => posts.map((p) => p.phase),
    now: () => clock,
    mics: () => requests.filter((r) => r.op.startsWith('mic.')).map((r) => r.op),
    mic: () => requests.findLast((r) => r.op === 'mic.start')!.data,
    /** The microphones open now. */
    open: () => requests.filter((r) => r.op === 'mic.start').length - requests.filter((r) => r.op === 'mic.stop').length,
    async tell(name: string, data: Record<string, unknown> = {}) {
      recorder.event(name, { session: s.mic().session, ...data });
      await settle(3);
    },
    async say(words: string) {
      s.hears = words;
      await s.tell('speech.started', { began_at: 0 });
      await s.tell('mic.silence', { heard: true });
    },
    async advance(ms: number) {
      await settle(5);
      for (const end = clock + ms; ;) {
        const next = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        clock = next?.at ?? end;
        if (!next) break;
        next.live = false;
        next.fn();
        await settle(3);
      }
    },
  };
  const recorder: Recorder = new Recorder({
    helper: { async request(op, data = {}) {
      requests.push({ op, data });
      return o.helper?.[op]?.() ?? ok({ microphone: 'granted', state: 'ready', text: s.hears });
    } },
    locale: null, device: () => 'selected', downloading: () => o.downloading ?? false, offer: (locale) => offered.push(locale),
    changed: () => queueMicrotask(() => bar.draw()), log: () => {},
  });
  const bar: Bar = new Bar({
    show: (view) => { s.view = view; },
    input: async (fields) => {
      posts.push(fields);
      return s.reply(fields.phase as string);
    },
    yieldFocus: async () => {
      s.yields += 1;
      s.keyboard = false;
      return s.handsBack;
    },
    hasKeyboard: () => s.keyboard, dictation: { recorder, locale: async () => 'zh-CN' },
    listensOn: () => s.always, echoCancel: () => s.echo, mayListen: (since = 0) => s.may && s.checked >= since, check: () => s.onCheck(), end: () => { s.ends += 1; }, restart: async () => {},
    settings: (need) => { opened.push(need); },
    after: (ms, fn) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    now: () => clock, log: () => {},
  }, 'window', o.text);
  bar.state(ON);
  return Object.assign(s, { bar, recorder });
}

/** Words held into the bar by the talk key. */
async function hold(s: ReturnType<typeof setup>, words = '最终文字') {
  const press = s.bar.press();
  s.hears = words;
  press('start');
  await settle(5);
  press('stop');
  await settle(5);
}

test('a held press writes what the user says into the bar, with only its own take\'s words', async () => {
  const s = setup(), press = s.bar.press();
  press('start');
  await settle(5);
  assert.deepEqual([s.mic().device, s.mic().level_events, s.view!.mic], ['selected', true, 'press']);
  s.recorder.event('speech.partial', { session: 'another', text: 'wrong' });
  await s.tell('mic.level', { rms: .28 });
  await s.tell('speech.partial', { text: ' 最 初 ' });
  assert.deepEqual([s.view!.text, s.view!.take!.levels.length], ['最初', 1]);
  press('stop');
  await settle(5);
  assert.deepEqual([s.view!.take, s.mics(), s.phases(), s.posts.at(-1)!.text], [null, ['mic.start', 'mic.stop'], ['draft_begin', 'draft_words', 'draft_ready', 'text'], '最终文字']);
  assert.deepEqual([s.posts.at(-1)!.draft_id, s.view!.text], [s.posts[0]!.draft_id, '']);
});

test('closing during setup or recognition drops late results and releases only the old microphone', async () => {
  const open = Promise.withResolvers<FakeAnswer>(), stop = Promise.withResolvers<FakeAnswer>();
  const s = setup({ helper: { 'mic.start': () => open.promise } });
  let ended = 0;
  const press = s.bar.press();
  press('start', () => { ended += 1; });
  await settle(5);
  s.bar.close();
  open.resolve(ok({}));
  await settle(5);
  assert.deepEqual(s.requests.at(-1), { op: 'mic.stop', data: { session: s.mic().session, discard: true } });
  assert.deepEqual([ended, s.phases()], [1, ['draft_begin']]);
  press('stop');
  assert.equal(s.recorder.recording, false);

  const late = setup({ always: true, helper: { 'mic.stop': () => stop.promise } });
  await settle(5);
  await late.tell('mic.silence', { heard: true });
  late.bar.close();
  stop.resolve(ok({ text: '旧会话的文字' }));
  await late.advance(5000);
  assert.deepEqual([late.bar.unsent, late.posts, late.open()], ['', [], 0]);
});

test('a take let go while the recogniser loads gives what was said until then', async () => {
  const open = Promise.withResolvers<FakeAnswer>();
  const s = setup({ helper: { 'mic.start': () => open.promise } }), press = s.bar.press();
  press('start');
  await settle(5);
  press('stop');
  open.resolve(ok({}));
  await settle(5);
  assert.deepEqual([s.mics(), s.posts.at(-1)!.text], [['mic.start', 'mic.pause', 'mic.stop'], '最终文字']);
});

test('one take at a time: the bar neither records over a press nor ends it', async () => {
  const s = setup(), other: TakeSink = { silence: () => {}, lost: () => {} };
  assert.equal(await s.recorder.start(other, { locale: async () => 'zh-CN' }), null);
  await hold(s);
  assert.deepEqual([s.view!.status, s.mics(), s.recorder.recording], [said('micBusy'), ['mic.start'], true]);
});

test('each way a take fails says why and leaves no microphone open', async () => {
  const states = ['ready', 'missing'];
  const ends: [string, Record<string, () => FakeAnswer>, [string, object] | null][] = [
    ['languageUnsupported', { 'speech.model': () => ok({ state: 'unsupported' }) }, null],
    ['modelMissing', { 'speech.model': () => ok({ state: 'missing' }) }, null],
    ['modelMissing', { 'mic.start': () => err('model_missing'), 'speech.model': () => ok({ state: states.shift() }) }, null],
    ['transcription_failed', {}, ['mic.silence', { heard: false }]],
    ['noDevice', {}, ['mic.lost', {}]],
  ];
  for (const [reason, helper, event] of ends) {
    const s = setup({ helper });
    s.recorder.keep = 'listening';
    s.bar.press()('start');
    await settle(5);
    if (event) await s.tell(...event as [string, Record<string, unknown>]);
    assert.deepEqual([s.view!.status, s.recorder.recording, s.phases()], [said(reason), false, ['draft_begin', 'draft_discard']], reason);
    assert.equal(s.mics().filter((op) => op === 'mic.stop').length, event ? 1 : 0, reason);
    assert.deepEqual(s.offered, reason === 'modelMissing' ? ['zh-CN'] : [], reason);
  }
  const loading = setup({ downloading: true });
  await hold(loading);
  assert.deepEqual([loading.view!.status, loading.requests.some((r) => r.op === 'speech.model')], [said('modelDownloading'), false]);
});

test('a sentence finished while the one before it is still on its way goes out next, by itself', async () => {
  const s = setup({ always: true });
  const first = Promise.withResolvers<AgentdReply>();
  s.reply = (phase) => (phase === 'text' ? first.promise : { status: 200, body: {} });
  await settle(5);
  await s.say('第一句');
  await s.advance(0);
  await s.say('第二句');
  await s.advance(0);
  const texts = () => s.posts.filter((p) => p.phase === 'text').map((p) => p.text);
  assert.deepEqual(texts(), ['第一句']);
  s.reply = () => ({ status: 200, body: {} });
  first.resolve({ status: 200, body: {} });
  await s.advance(0);
  assert.deepEqual([texts(), s.view!.text], [['第一句', '第二句'], '']);
});

test('a sentence whose answer was lost goes again under its own id before the next one, never with it', async () => {
  const s = setup({ always: true }), taken = new Map<unknown, unknown>();
  s.reply = (phase) => {
    if (phase !== 'text') return { status: 200, body: {} };
    const { request_id, text } = s.posts.at(-1)!, again = taken.has(request_id);
    taken.set(request_id, text);
    if (taken.size === 1 && !again) throw new Error('reply lost');
    return { status: 200, body: {} };
  };
  await settle(5);
  for (const words of ['第一句', '第二句']) {
    await s.say(words);
    await s.advance(0);
  }
  assert.deepEqual([[...taken.values()], s.view!.text], [['第一句', '第二句'], '']);
  assert.deepEqual(s.phases().slice(-5), ['text', 'text', 'draft_begin', 'draft_ready', 'text']);
});

test('a lost text the user typed, stopped or paused goes again only when the user sends it, under the same id and with what was added', async () => {
  const cases: Record<string, (s: ReturnType<typeof setup>) => void> = {
    typed: () => {},
    stopped: (s) => {
      s.bar.notice('acting', { token: 'b', label: '填写合计' });
      s.bar.act('stop', {});
    },
    'stopped by Escape in another app': (s) => s.bar.notice('interrupted'),
    paused: (s) => {
      s.bar.state({ ...ON, phase: 'paused' });
      s.bar.state(ON);
    },
  };
  for (const [name, then] of Object.entries(cases)) for (const onItsWay of [false, true]) {
    const s = setup(), answer = Promise.withResolvers<AgentdReply>();
    const texts = () => s.posts.filter((p) => p.phase === 'text').map((p) => p.text);
    s.reply = (phase) => (phase === 'text' ? answer.promise : { status: 200, body: {} });
    if (name === 'typed') {
      s.bar.act('edit', { text: '再加一行' });
      s.bar.act('send', {});
      await settle(5);
    } else await hold(s, '再加一行');
    if (onItsWay) then(s);
    answer.reject(new Error('reply lost'));
    await settle(5);
    if (!onItsWay) then(s);
    s.reply = () => ({ status: 200, body: {} });
    const press = s.bar.press();
    press('start');
    await settle(5);
    press('discard');
    await hold(s, '再居中');
    await s.advance(5000);
    assert.deepEqual([texts(), s.view!.text], [['再加一行'], '再加一行再居中'], name);
    s.bar.act('send', {});
    await s.advance(0);
    assert.deepEqual([texts(), s.view!.text], [['再加一行', '再加一行', '再居中'], ''], name);
    const [first, again] = s.posts.filter((p) => p.phase === 'text');
    assert.equal(again!.request_id, first!.request_id, name);
  }
});

test('words heard after the user sent the field wait for their own check, though what was sent goes in two', async () => {
  for (const may of [true, false]) {
    const s = setup({ always: true });
    const texts = () => s.posts.filter((p) => p.phase === 'text').map((p) => p.text);
    let answer = Promise.withResolvers<AgentdReply>();
    s.reply = (phase) => (phase === 'text' ? answer.promise : { status: 200, body: {} });
    await settle(5);
    await s.say('第一句');
    await s.advance(0);
    s.checked = 0;
    await s.say('第二句');
    answer.reject(new Error('reply lost'));
    await settle(5);
    answer = Promise.withResolvers<AgentdReply>();
    s.bar.act('send', {});
    await settle(5);
    await s.say('第三句');
    s.reply = () => ({ status: 200, body: {} });
    answer.resolve({ status: 200, body: {} });
    await settle(5);
    assert.deepEqual([texts(), s.view!.text], [['第一句', '第一句', '第二句'], '第三句']);
    s.may = may;
    s.checked = Infinity;
    await s.advance(200);
    assert.deepEqual([texts().slice(3), s.view!.text], may ? [['第三句'], ''] : [[], '第三句']);
  }
});

test('an answer to words whose reply was lost shows, and undo does not bring them back', async () => {
  const s = setup();
  s.reply = (phase) => { if (phase === 'text') throw new Error('reply lost'); return { status: 200, body: {} }; };
  await hold(s, '第一句');
  s.bar.notice('interrupted');
  await hold(s, '第二句');
  assert.equal(s.view!.text, '第一句第二句');
  s.bar.notice('answer', { token: s.posts.find((p) => p.phase === 'text')!.request_id as string, label: '好了' });
  assert.deepEqual([s.view!.text, s.view!.status], ['第二句', '好了']);
  s.bar.act('undo', {});
  assert.equal(s.view!.text, '');

  const noise = setup({ always: true });
  let lost = 1;
  noise.reply = (phase) => { if (phase === 'text' && lost-- > 0) throw new Error('reply lost'); return { status: 200, body: {} }; };
  await settle(5);
  await noise.say('第一句');
  await noise.advance(0);
  await noise.tell('speech.partial', { text: '嗯' });
  noise.hears = '';
  await noise.tell('mic.silence', { heard: true });
  const [first, again] = noise.posts.filter((p) => p.phase === 'text');
  assert.equal(again!.request_id, first!.request_id);
  noise.bar.notice('answer', { token: first!.request_id as string, label: '一共 320 元' });
  assert.deepEqual([noise.view!.text, noise.view!.status, noise.view!.tone], ['', '一共 320 元', 'reply']);
});

test('a sentence lost while the next one is spoken, or lost twice, does not get either refused', async () => {
  for (const losses of [1, 2]) {
    const s = setup({ always: true }), first = Promise.withResolvers<void>(), taken: unknown[] = [];
    let lost = 0, draft: unknown;
    // As agentd: it knows the newest draft only, and any text ends it.
    const agentd = (phase: string): AgentdReply => {
      const { draft_id, text } = s.posts.at(-1)!;
      if (phase === 'draft_begin') draft = draft_id;
      else if (draft_id && draft_id !== draft) return { status: 409, body: { error: 'stale_draft' } };
      if (phase === 'text') taken.push(text);
      if (phase === 'text' || phase === 'draft_discard') draft = undefined;
      return { status: 200, body: {} };
    };
    s.reply = async (phase) => {
      if (phase !== 'text' || lost >= losses) return agentd(phase);
      lost += 1;
      if (losses === 1) await first.promise;
      throw new Error('not sent');
    };
    await settle(5);
    await s.say('第一句');
    await s.advance(0);
    s.hears = '第二句';
    await s.tell('speech.partial', { text: '第二句' });
    first.resolve();
    await settle(5);
    await s.tell('mic.silence', { heard: true });
    await s.advance(0);
    assert.deepEqual([taken, s.view!.text], [['第一句', '第二句'], '']);
  }
});

test('the end of a take that got lost is told again until agentd has it', async () => {
  const s = setup(), press = s.bar.press();
  press('start');
  await settle(5);
  const failures = [() => { throw new Error('not sent'); }, () => ({ status: 503, body: {} })];
  s.reply = (phase) => (phase === 'draft_discard' && failures.shift()?.()) || { status: 200, body: {} };
  press('discard');
  await s.advance(10_000);
  const { draft_id } = s.posts[0]!;
  assert.deepEqual(s.posts.slice(1), Array(3).fill({ phase: 'draft_discard', draft_id }));
});

test('an answer that comes before its request is confirmed stays when that confirmation is lost', async () => {
  const s = setup(), reply = Promise.withResolvers<AgentdReply>();
  s.reply = (phase) => (phase === 'text' ? reply.promise : { status: 200, body: {} });
  await hold(s, '合计多少');
  s.bar.notice('answer', { token: s.posts.find((p) => p.phase === 'text')!.request_id as string, label: '一共 320 元' });
  reply.reject(new Error('reply lost'));
  await settle(5);
  assert.deepEqual([s.view!.text, s.view!.status, s.view!.sending], ['', '一共 320 元', false]);
});

test('a second sentence waits for the user once the microphone was off while the first was on its way', async () => {
  const s = setup({ always: true }), first = Promise.withResolvers<AgentdReply>();
  s.reply = (phase) => phase === 'text' ? first.promise : { status: 200, body: {} };
  await settle(5);
  for (const words of ['第一句', '第二句']) {
    await s.say(words);
    await s.advance(0);
  }
  s.bar.act('mic', {});
  s.bar.act('mic', {});
  s.reply = () => ({ status: 200, body: {} });
  first.resolve({ status: 200, body: {} });
  await s.advance(5000);
  assert.deepEqual([s.posts.filter((p) => p.phase === 'text').map((p) => p.text), s.view!.text], [['第一句'], '第二句']);
  // The next one does not take it along.
  await hold(s, '，第三句');
  await s.advance(5000);
  assert.deepEqual([s.posts.filter((p) => p.phase === 'text').map((p) => p.text), s.view!.text], [['第一句'], '第二句，第三句']);
});

test('agentd gets the newest words while the user speaks, one call at a time, and none once the sentence is over', async () => {
  const s = setup({ always: true }), first = Promise.withResolvers<AgentdReply>();
  const told = () => s.posts.filter((p) => p.phase === 'draft_words').map((p) => p.text);
  let held = true;
  s.reply = (phase) => phase === 'draft_words' && held ? first.promise : { status: 200, body: {} };
  await settle(5);
  for (const text of ['打开', '打开设置', '打开设置然后']) await s.tell('speech.partial', { text });
  assert.deepEqual([s.phases()[0], told()], ['draft_begin', ['打开']]);
  held = false;
  first.resolve({ status: 200, body: {} });
  await settle(5);
  assert.deepEqual(told(), ['打开', '打开设置然后']);
  await s.say('打开设置然后关掉');
  await s.advance(0);
  assert.deepEqual([told().length, s.posts.at(-1)!.text], [2, '打开设置然后关掉']);
});

test('words that only the user sends are not told while spoken', async () => {
  const s = setup(), press = s.bar.press();
  s.bar.act('edit', { text: '把' });
  press('start');
  await settle(5);
  await s.tell('speech.partial', { text: '合计' });
  assert.equal(s.phases().includes('draft_words'), false);
});

test('typing, a click in the field or Esc before overheard words go out keeps them and sends nothing', async () => {
  for (const act of ['touch', 'edit', 'escape'] as const) {
    const s = setup({ always: true });
    await settle(5);
    s.checked = 0;
    await s.say('最终文字');
    await s.advance(500);
    s.bar.act(act, { text: '最终文字改' });
    s.checked = Infinity;
    await s.advance(5000);
    assert.deepEqual([s.phases().includes('text'), s.view!.text], [false, act === 'edit' ? '最终文字改' : '最终文字'], act);
  }
});

test('Esc twice within 2 s stops the step she is on by then, and never ends the collaboration', async () => {
  for (const next of ['acting', 'yielding', 'responding', 'lookingUp']) {
    const s = setup(), hint = said('escapeAgainStop'), text = next === 'acting' ? '填写合计' : said(next);
    s.bar.notice('acting', { token: 'a', label: '打开表格' });
    s.bar.act('escape', {});
    await s.advance(900);
    s.bar.notice(next, { token: 'b', label: '填写合计' });
    assert.equal(s.view!.status, hint, next);
    s.bar.act('escape', {});
    await settle(5);
    assert.deepEqual([s.posts, s.view!.status, s.ends], [[{ phase: 'interrupt', token: 'b' }], text, 0], next);
    s.bar.notice(next, { token: 'c', label: '填写合计' });
    s.bar.act('escape', {});
    await s.advance(1900);
    s.bar.notice(next, { token: 'd', label: '填写合计' });
    await s.advance(100);
    assert.equal(s.view!.status, text, next + ' once the hint is over');
    s.bar.act('escape', {});
    s.bar.notice(next, { token: 'e', label: '填写合计' });
    s.bar.notice('ready');
    s.bar.act('escape', {});
    await settle(5);
    assert.deepEqual([s.posts.length, s.ends], [1, 0], next + ' done meanwhile');
  }
});

test('a request that waited can be stopped once it starts, and a late notice of the one before it cannot', async () => {
  for (const result of ['stale_review', 'interrupted']) {
    const s = setup();
    s.bar.notice('acting', { token: 'a', label: '打开计算器' });
    s.bar.notice(result);
    s.bar.notice('responding', { token: 'a', label: '' });
    assert.deepEqual([s.view!.stops, s.view!.status], [false, said(result)], result);
    s.bar.notice('responding', { token: 'b', label: '' });
    assert.deepEqual([s.view!.stops, s.view!.status], [true, said('responding')], result);
    s.bar.act('escape', {});
    s.bar.act('escape', {});
    await settle(5);
    assert.deepEqual([s.posts, s.ends], [[{ phase: 'interrupt', token: 'b' }], 0], result);
  }
});

test('a stop goes out at once, also while something sent before it has no answer', async () => {
  const s = setup();
  s.reply = phase => phase === 'interrupt' ? { status: 200, body: {} } : new Promise(() => {});
  await hold(s);
  s.bar.notice('acting', { token: 'b', label: '填写合计' });
  s.bar.act('stop', {});
  await settle(5);
  assert.deepEqual(s.posts.at(-1), { phase: 'interrupt', token: 'b' });
});

test('a text still waiting to go out when the user stops her stays in the bar', async () => {
  const s = setup(), first = Promise.withResolvers<AgentdReply>();
  s.reply = phase => phase === 'draft_ready' ? first.promise : { status: 200, body: {} };
  await hold(s);
  s.bar.notice('acting', { token: 'b', label: '填写合计' });
  s.bar.act('stop', {});
  first.resolve({ status: 200, body: {} });
  await s.advance(0);
  assert.deepEqual([s.phases().includes('text'), s.phases().at(-1), s.view!.text, s.view!.sending], [false, 'interrupt', '最终文字', false]);
  s.bar.act('send', {});
  await settle(5);
  assert.deepEqual([s.posts.at(-1)!.text, s.posts.at(-1)!.draft_id, s.view!.text], ['最终文字', undefined, '']);
});

test('a stop during recognition keeps the final words for a manual send, even if it overtakes the automatic send', async () => {
  for (const early of [true, false]) {
    const s = setup(), press = s.bar.press();
    s.bar.notice('acting', { token: 'a', label: '填写合计' });
    press('start');
    await settle(5);
    await s.tell('speech.partial', { text: '点一下' });
    if (early) s.bar.notice('interrupted');
    else s.reply = phase => ({ status: 200, body: { ok: phase !== 'text' } });
    press('stop');
    await settle(10);
    assert.deepEqual([s.phases().includes('text'), s.view!.text, s.view!.sending], [!early, '最终文字', false]);
    s.reply = () => ({ status: 200, body: { ok: true } });
    s.bar.act('edit', { text: '改过的文字' });
    s.bar.act('send', {});
    await settle(10);
    assert.deepEqual([s.posts.at(-1)!.text, s.posts.at(-1)!.draft_id, s.view!.text], ['改过的文字', undefined, '']);
  }
});

test('overheard words that wait for their check stay in the bar when the user stops her', async () => {
  const s = setup({ always: true });
  await settle(5);
  await s.say('第一句');
  await s.advance(0);
  s.bar.notice('acting', { token: 'a', label: '填写合计' });
  s.checked = 0;
  await s.say('第二句');
  s.bar.notice('interrupted');
  s.checked = Infinity;
  await s.advance(5000);
  assert.deepEqual([s.posts.filter((p) => p.phase === 'text').map((p) => p.text), s.view!.text], [['第一句'], '第二句']);
});

test('stop can be retried after a lost request, without a late failure changing the next step', async () => {
  const s = setup(), late = Promise.withResolvers<AgentdReply>();
  s.bar.notice('acting', { token: 'one', label: '填写合计' });
  s.reply = () => ({ status: 503, body: {} });
  s.bar.act('stop', {});
  await settle();
  assert.deepEqual([s.view!.stops, s.view!.status], [true, said('failed')]);
  s.reply = () => late.promise;
  s.bar.act('stop', {});
  await settle();
  s.bar.notice('interrupted');
  s.bar.notice('acting', { token: 'two', label: '显示报表' });
  late.reject(new Error('lost response'));
  await settle();
  assert.deepEqual([s.view!.stops, s.view!.status], [true, '显示报表']);
  s.reply = () => ({ status: 200, body: {} });
  s.bar.act('stop', {});
  await settle();
  assert.deepEqual(s.posts.map(p => p.token), ['one', 'one', 'two']);
  assert.equal(s.view!.stops, false);
});

test('a late notice of a request that began while the user spoke brings no stop back', async () => {
  const s = setup(), press = s.bar.press();
  press('start');
  await settle(5);
  s.bar.notice('responding', { token: 'a', label: '' });
  s.bar.notice('stale_review');
  press('stop');
  await settle(5);
  s.bar.act('undo', {});
  s.bar.notice('responding', { token: 'a', label: '' });
  assert.equal(s.view!.stops, false);
});

test('what the user was writing or saying when the session ended by itself is there after the restart and never goes out by itself', async () => {
  const typed = setup();
  typed.bar.act('edit', { text: '把合计' });
  typed.bar.standby();
  assert.equal(typed.bar.unsent, '把合计');
  const heard = setup({ always: true });
  await settle(5);
  await heard.say('把合计');
  await heard.tell('speech.started', { began_at: 0 });
  await heard.tell('speech.partial', { text: '填上' });
  heard.bar.standby();
  await heard.advance(5000);
  assert.deepEqual([heard.bar.unsent, heard.open(), heard.phases().includes('text')], ['把合计填上', 0, false]);
  const answer = Promise.withResolvers<AgentdReply>(), late = setup();
  late.reply = () => answer.promise;
  late.bar.act('edit', { text: '发邮件' });
  late.bar.act('send', {});
  await settle(5);
  late.bar.standby();
  assert.deepEqual([late.bar.unsent, late.view!.sending], ['发邮件', false]);
  answer.resolve({ status: 200, body: {} });
  await settle(5);
  assert.equal(late.bar.unsent, '');
  const again = setup({ text: '把合计填上' });
  await again.advance(5000);
  assert.deepEqual([again.view!.text, again.posts], ['把合计填上', []]);
  again.bar.act('send', {});
  await settle(5);
  assert.deepEqual(again.posts.map((p) => p.text), ['把合计填上']);
});

test('words held back by Esc are not sent by the next sentence either', async () => {
  const s = setup({ always: true });
  await settle(5);
  await s.say('打开表格');
  s.bar.act('escape', {});
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [0, 'waits']);
  await hold(s, '，填上合计');
  await s.advance(5000);
  assert.deepEqual([s.view!.text, s.phases().includes('text')], ['打开表格，填上合计', false]);
  s.bar.act('send', {});
  await settle(5);
  assert.equal(s.posts.at(-1)!.text, '打开表格，填上合计');
});

test('words added to typed ones wait for the user, and too long ones are not kept', async () => {
  const typed = setup();
  typed.bar.act('edit', { text: '把' });
  await hold(typed);
  await typed.advance(5000);
  assert.deepEqual([typed.view!.text, typed.phases().includes('text')], ['把最终文字', false]);
  const long = setup();
  await hold(long, '长'.repeat(2001));
  assert.deepEqual([long.view!.text, long.view!.status], ['', said('longDraft')]);
});

test('without the setting the microphone opens for a press alone', async () => {
  const s = setup();
  s.bar.speaks(true);
  s.bar.speaks(false);
  await s.advance(5000);
  assert.deepEqual([s.mics(), s.view!.mic], [[], 'press']);
});

test('while she keeps listening, a sentence is told to agentd at its first word, goes out by itself, and the next is heard', async () => {
  const s = setup({ always: true });
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic, s.view!.take, s.posts], [1, 'open', null, []]);
  assert.deepEqual([s.mic().end_silence_ms, s.mic().no_speech_ms], [800, 60_000]);
  assert.equal(s.recorder.speaking, false, 'nobody speaks yet');
  await s.tell('speech.started', { began_at: 0 });
  assert.deepEqual([s.phases(), s.recorder.speaking], [[], true]);
  await s.tell('speech.partial', { text: '把' });
  assert.deepEqual([s.phases(), s.view!.text], [['draft_begin', 'draft_words'], '把']);
  await s.say('把合计填上');
  await s.advance(0);
  assert.deepEqual(s.posts.filter((p) => p.phase === 'text').map((p) => p.text), ['把合计填上']);
  assert.equal(s.open(), 1);
});

test('while she keeps listening the bar shows no open microphone once the sentence is only recognised', async () => {
  const stop = Promise.withResolvers<FakeAnswer>();
  const s = setup({ always: true, helper: { 'mic.stop': () => stop.promise } });
  await settle(5);
  await s.tell('speech.partial', { text: '把合计' });
  assert.equal(s.view!.mic, 'open');
  await s.tell('mic.silence', { heard: true });
  assert.deepEqual([s.view!.mic, s.view!.status], ['waits', said('processing')]);
});

test('a noise or a silence without words leaves her work and her answer alone and the microphone opens again', async () => {
  const s = setup({ always: true });
  await settle(5);
  await s.say('合计是多少');
  await s.advance(2000);
  s.bar.notice('answer', { token: s.posts.at(-1)!.request_id as string, label: '一共 320 元' });
  const before = s.posts.length;
  for (const [noise, text] of [[true, ''], [true, '。'], [false, '']] as const) {
    s.hears = text;
    if (noise) await s.tell('speech.started', { began_at: 0 });
    if (text) await s.tell('speech.partial', { text });
    await s.tell('mic.silence', { heard: noise });
    assert.deepEqual([s.posts.length, s.view!.status, s.view!.tone, s.view!.take, s.open(), s.view!.mic], [before, '一共 320 元', 'reply', null, 1, 'open'], noise + text);
  }
});

test('a typed question and a yes go out also when the app in front does not tell where the keyboard went', async () => {
  const s = setup();
  s.handsBack = false;
  s.bar.act('edit', { text: '这是什么' });
  s.bar.act('send', {});
  await settle(10);
  const sent = s.posts.find((p) => p.phase === 'text')!;
  assert.deepEqual([sent?.text, s.view!.text], ['这是什么', '']);
  s.bar.notice('review', { token: 'r', label: '发送给小明' });
  // A click that was on the card before this one decides nothing.
  s.bar.act('confirm', { token: 'q' });
  await settle(10);
  assert.deepEqual([s.posts.at(-1)!.phase, s.view!.card?.token], ['text', 'r']);
  s.bar.act('confirm', { token: 'r' });
  await settle(10);
  assert.deepEqual(s.posts.at(-1), { phase: 'confirm', token: 'r' });
});

test('while the user writes in the bar what the room says is not heard, and never takes the keyboard from them', async () => {
  const s = setup({ always: true });
  await settle(5);
  s.keyboard = true;
  s.bar.act('enter', {});
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [0, 'waits'], 'the cursor is in the field');
  s.bar.act('edit', { text: '把合' });
  s.bar.act('leave', {});
  await settle(5);
  assert.deepEqual([s.open(), s.view!.take, s.view!.text, s.yields], [0, null, '把合', 0], 'words are left there');
  s.bar.act('edit', { text: '' });
  await settle(5);
  assert.equal(s.open(), 1);
  // The keyboard is on a button of the bar.
  await s.tell('speech.partial', { text: '你好' });
  assert.ok(s.posts.some((p) => p.phase === 'draft_begin'));
  assert.equal(s.yields, 0);
});

test('a click into the field while a sentence is heard keeps its words there to be changed', async () => {
  const s = setup({ always: true });
  await settle(5);
  await s.tell('speech.partial', { text: '把合计' });
  s.hears = '把合计填上';
  s.bar.act('enter', {});
  await s.advance(5000);
  assert.deepEqual([s.view!.text, s.view!.take, s.open(), s.phases().at(-1)], ['把合计填上', null, 0, 'draft_ready']);
});

test('a pause before overheard words go out keeps them as a draft that never goes out by itself', async () => {
  const s = setup({ always: true });
  await settle(5);
  s.checked = 0;
  await s.say('把合计发出去');
  await s.advance(500);
  s.bar.state({ ...ON, phase: 'paused' });
  assert.equal(s.view!.status, said('interrupted'));
  s.checked = Infinity;
  s.bar.state(ON);
  await s.advance(5000);
  assert.deepEqual([s.phases().includes('text'), s.view!.text], [false, '把合计发出去']);
});

test('where the system takes her voice out she is talked over: the microphone stays open and her work gets the words', async () => {
  let echo = true;
  const s = setup({ always: true, helper: { 'mic.start': () => ok({ echo_cancelled: echo }) } });
  await settle(5);
  assert.equal(s.mic().echo_cancel, true);
  s.bar.speaks(true);
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [1, 'open']);
  await s.tell('speech.partial', { text: '停' });
  assert.deepEqual(s.posts.filter((p) => p.phase === 'draft_words').map((p) => p.text), ['停']);
  await s.say('停');
  await s.advance(0);
  assert.equal(s.open(), 1, 'it listens on while she still speaks');
  echo = false;
  await s.tell('mic.echo', { echo_cancelled: false });
  assert.deepEqual([s.open(), s.view!.mic], [0, 'waits'], 'another output took it away');
});

test('a sentence that waited goes out though the one after it is lost with the echo canceller', async () => {
  const s = setup({ always: true, helper: { 'mic.start': () => ok({ state: 'ready', echo_cancelled: true }) } });
  await settle(5);
  s.bar.speaks(true);
  s.checked = 0;
  await s.say('第一句');
  await settle(5);
  await s.tell('speech.partial', { text: '第二' });
  assert.equal(s.view!.text, '第一句第二');
  await s.tell('mic.echo', { echo_cancelled: false });
  s.checked = Infinity;
  await s.advance(5000);
  assert.deepEqual(s.posts.filter((p) => p.phase === 'text').map((p) => p.text), ['第一句']);
});

test('on a non-default speaker echo cancellation is not asked for and the microphone closes while she speaks', async () => {
  const s = setup({ always: true, echo: false, helper: { 'mic.start': () => ok({ echo_cancelled: false }) } });
  await settle(5);
  assert.equal(s.mic().echo_cancel, undefined);
  s.bar.speaks(true);
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [0, 'waits']);

  // Switching to a non-default speaker while an echo-cancelled take is already open closes it when she speaks.
  const live = setup({ always: true, helper: { 'mic.start': () => ok({ echo_cancelled: true }) } });
  await settle(5);
  assert.equal(live.mic().echo_cancel, true);
  live.bar.speaks(true);
  await settle(5);
  assert.equal(live.open(), 1);
  live.echo = false;
  live.bar.draw();
  await settle(5);
  assert.deepEqual([live.open(), live.view!.mic], [0, 'waits']);
});

test('the microphone is closed while she speaks and opens 300 ms after', async () => {
  const s = setup({ always: true });
  await settle(5);
  s.bar.speaks(true);
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [0, 'waits']);
  s.bar.speaks(false);
  await s.advance(200);
  s.bar.speaks(true);
  await s.advance(5000);
  assert.equal(s.open(), 0, 'she went on speaking');
  s.bar.speaks(false);
  await s.advance(250);
  assert.equal(s.open(), 0);
  await s.advance(100);
  assert.deepEqual([s.open(), s.view!.mic], [1, 'open']);
});

test('a mute, a rest, a pause, a call or lock, the setting, a card, the end and the closed window each close the microphone', async () => {
  const ways: Record<string, [(s: ReturnType<typeof setup>) => void, ((s: ReturnType<typeof setup>) => void) | null]> = {
    mute: [(s) => s.bar.act('mic', {}), (s) => s.bar.act('mic', {})],
    dormant: [(s) => s.bar.state({ ...ON, phase: 'dormant' }), (s) => s.bar.state(ON)],
    paused: [(s) => s.bar.state({ ...ON, phase: 'paused' }), (s) => s.bar.state(ON)],
    outside: [(s) => { s.may = false; s.bar.draw(); }, (s) => { s.may = true; s.bar.draw(); }],
    setting: [(s) => { s.always = false; s.bar.draw(); }, (s) => { s.always = true; s.bar.draw(); }],
    card: [(s) => s.bar.notice('review', { token: 'r', label: '打开？' }), (s) => s.bar.act('decline', { token: 'r' })],
    standby: [(s) => s.bar.standby(), null],
    closed: [(s) => s.bar.close(), null],
  };
  for (const [name, [close, reopen]] of Object.entries(ways)) {
    const s = setup({ always: true });
    await settle(5);
    assert.equal(s.open(), 1, name);
    close(s);
    await s.advance(3000);
    assert.equal(s.open(), 0, name);
    reopen?.(s);
    await settle(5);
    assert.equal(s.open(), reopen ? 1 : 0, name + ' over');
  }
});

test('a mute ends the take the user pressed for, and nothing said after it goes out', async () => {
  const s = setup({ always: true });
  const press = s.bar.press();
  press('start');
  await settle(5);
  assert.equal(s.open(), 1);
  s.bar.act('mic', {});
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic, s.view!.take], [0, 'muted', null]);
  s.hears = '静音以后';
  press('stop');
  await s.advance(3000);
  assert.deepEqual([s.phases().includes('text'), s.view!.text], [false, '']);
});

test('when listening stops, automatic dictation stays editable until the user sends it', async () => {
  const interruptions = ['mute', 'meeting', 'setting', 'dormant', 'reconnecting'] as const;
  for (const when of ['recognising', 'unchecked', 'queued']) for (const why of interruptions) {
    const stop = Promise.withResolvers<FakeAnswer>(), ready = Promise.withResolvers<AgentdReply>();
    const s = setup({ always: true, helper: { 'mic.stop': () => stop.promise } });
    if (when === 'unchecked') s.checked = 0;
    s.reply = phase => phase === 'draft_ready' ? ready.promise : { status: 200, body: {} };
    await settle(5);
    if (why !== 'dormant') await s.tell('speech.partial', { text: '把合计' });
    await s.tell('mic.silence', { heard: true });
    const words = '把合计发给老板';
    if (when !== 'recognising') stop.resolve(ok({ text: words }));
    await s.advance(when === 'queued' ? 2100 : 500);
    if (why === 'mute') s.bar.act('mic', {});
    else if (why === 'meeting') s.may = false;
    else if (why === 'setting') s.always = false;
    else s.bar.state({ ...ON, phase: why });
    s.bar.state(ON);
    s.may = s.always = true;
    s.checked = Infinity;
    s.bar.draw();
    stop.resolve(ok({ text: words }));
    ready.resolve({ status: 200, body: {} });
    await s.advance(5000);
    assert.deepEqual([s.phases().includes('text'), s.view!.text, s.view!.sending], [false, words, false], when + why);
    s.bar.act('send', {});
    await settle(5);
    assert.deepEqual(s.posts.filter(p => p.phase === 'text').map(p => p.text), [words]);
    s.bar.close();
  }
  const pressed = setup({ always: true });
  pressed.may = false;
  await hold(pressed, '停一下');
  await pressed.advance(5000);
  assert.equal(pressed.posts.at(-1)!.text, '停一下');
});

test('words it heard by itself go out only after a check newer than them; words the user pressed for do not wait', async () => {
  for (const may of [true, false]) {
    const s = setup({ always: true });
    await settle(5);
    s.checked = 0;
    await s.say('把合计发给老板');
    await s.advance(1500);
    assert.equal(s.phases().includes('text'), false, 'not checked yet');
    s.may = may;
    s.checked = Infinity;
    await s.advance(200);
    assert.deepEqual([s.phases().includes('text'), s.view!.text], [may, may ? '' : '把合计发给老板']);
  }
  const recorded = setup({ always: true });
  await settle(5);
  // As the shell's: a check tells what was so when it was made.
  recorded.onCheck = () => { recorded.may = false; recorded.checked = recorded.now(); };
  recorded.checked = 0;
  await recorded.say('把合计发给老板');
  await recorded.advance(5000);
  assert.deepEqual([recorded.phases().includes('text'), recorded.view!.text], [false, '把合计发给老板'], 'another program records since the last check');
  const unchecked = setup({ always: true });
  await settle(5);
  unchecked.checked = 0;
  await unchecked.say('把合计发给老板');
  await unchecked.advance(4500);
  unchecked.checked = Infinity;
  await unchecked.advance(5000);
  assert.deepEqual([unchecked.phases().includes('text'), unchecked.view!.text], [false, '把合计发给老板'], 'no check came');
  const pressed = setup({ always: true });
  pressed.checked = 0;
  await hold(pressed);
  await pressed.advance(2000);
  assert.equal(pressed.phases().includes('text'), true);
});

test('a sentence cut short from outside closes the microphone at once and stays as a draft that never goes out by itself', async () => {
  const cases: Record<string, [FakeAnswer, string, ((s: ReturnType<typeof setup>) => void)?]> = {
    heard: [ok({ text: '把合计填上' }), '把合计填上'],
    failed: [err('timeout'), '把合计'],
    empty: [ok({ text: '' }), '把合计'],
    'an error meanwhile': [ok({ text: '把合计填上' }), '把合计填上', (s) => s.bar.notice('failed')],
    'a card meanwhile': [ok({ text: '把合计填上' }), '把合计填上', (s) => s.bar.notice('review', { token: 'r', label: '打开？' })],
  };
  for (const [name, [answer, text, meanwhile]] of Object.entries(cases)) {
    const stop = Promise.withResolvers<FakeAnswer>(), s = setup({ always: true, helper: { 'mic.stop': () => stop.promise } });
    await settle(5);
    await s.tell('speech.partial', { text: '把合计' });
    s.may = false;
    s.bar.draw();
    assert.deepEqual([s.open(), s.requests.at(-1)!.data.discard, s.view!.text], [0, undefined, '把合计'], name);
    meanwhile?.(s);
    s.may = true;
    stop.resolve(answer);
    await settle(5);
    if (s.view!.card) s.bar.act('decline', { token: s.view!.card.token });
    await s.advance(5000);
    assert.deepEqual([s.view!.text, s.phases().includes('text'), s.phases().includes('draft_discard'), s.open()], [text, false, false, 0], name);
    s.bar.act('send', {});
    await settle(5);
    assert.equal(s.posts.at(-1)!.text, text, name);
  }
});

test('a microphone that does not open turns listening off with its reason instead of asking again', async () => {
  const s = setup({ always: true, helper: { 'mic.start': () => err('no_audio_device') } });
  await s.advance(5000);
  assert.deepEqual([s.mics(), s.view!.mic, s.view!.status], [['mic.start'], 'muted', said('noDevice')]);
});

test('a press and another page\'s take each have the microphone before the listening one, which goes on after', async () => {
  const s = setup({ always: true });
  await settle(5);
  await hold(s, '停一下');
  assert.equal(s.posts.at(-1)!.text, '停一下');
  assert.equal(s.open(), 1, 'it listens again');
  const other: TakeSink = { silence: () => {}, lost: () => {} };
  assert.equal(await s.recorder.start(other, { locale: async () => 'zh-CN' }), null);
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [1, 'waits']);
  await s.recorder.cancel(other);
  await settle(5);
  assert.deepEqual([s.open(), s.view!.mic], [1, 'open']);
});

const at = (s: ReturnType<typeof setup>, stage: NonNullable<BarView['step']>['stage'], since = s.now()) => s.bar.doing({ step: { stage, since }, need: null });

test('a stage shows once it has lasted 300 ms, and at once when none shows or the user has to act', async () => {
  const s = setup(), stage = () => s.view!.step?.stage ?? null;
  at(s, 'think');
  assert.equal(stage(), 'think');
  at(s, 'act');
  await s.advance(200);
  at(s, 'look');
  await s.advance(299);
  assert.equal(stage(), 'think', 'the one that lasted 200 ms never showed');
  await s.advance(1);
  assert.deepEqual(s.view!.step, { stage: 'look', since: s.now() - 300 });
  at(s, 'act', s.now() - 250);
  await s.advance(50);
  assert.equal(stage(), 'act', 'its time on the way here counts');
  for (const now of ['count', 'user'] as const) {
    at(s, 'think');
    at(s, now);
    assert.equal(stage(), now);
    await s.advance(1000);
    assert.equal(stage(), now);
  }
  // Nothing of a request that is over comes after it.
  at(s, 'think');
  s.bar.doing({ step: null, need: 'busy' });
  await s.advance(1000);
  assert.deepEqual([stage(), s.view!.need], [null, 'busy']);
  for (const over of [() => s.bar.state({ ...ON, phase: 'paused' }), () => s.bar.notice('failed')]) {
    at(s, 'think');
    at(s, 'act');
    over();
    await s.advance(1000);
    assert.equal(stage(), null, String(over));
  }
  at(s, 'think');
  at(s, 'act');
  s.bar.standby();
  await s.advance(1000);
  assert.equal(stage(), null);
});

test('a stage changes nothing else in the bar', async () => {
  const s = setup(), rest = () => ({ ...s.view!, step: null });
  s.bar.notice('acting', { token: 'one', label: '✓ 城市' });
  let before = rest();
  at(s, 'act');
  assert.deepEqual(rest(), before);
  s.bar.notice('ready');
  s.bar.notice('review', { token: 'card', label: '去做' });
  before = rest();
  at(s, 'user');
  assert.deepEqual([rest(), s.view!.card?.token], [before, 'card']);
});

test('the bar opens the place for what she lacks, where the user can allow it', () => {
  const s = setup();
  s.bar.act('settings', {});
  for (const need of ['accessibility', 'input_monitoring', 'computer_use', 'busy', 'picture'] as const) {
    s.bar.doing({ step: null, need });
    s.bar.act('settings', {});
  }
  assert.deepEqual(s.opened, ['accessibility', 'input_monitoring', 'computer_use']);
});
