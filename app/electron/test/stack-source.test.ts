// The stack's own cards (computer use, voice hint, drop) and what the shell does with agentd's: the count, the sound, the
// system notifications it posts, reports and takes back, and agentd going away (src/common/stack-source.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComputerUseActivity } from '../src/common/computer-control.ts';
import { i18n } from '../src/common/i18n.ts';
import type { SystemNote } from '../src/common/notify.ts';
import type { Cancel, EventSource, StreamEvent } from '../src/common/page.ts';
import { voiceCard } from '../src/common/stack-cards.ts';
import { StackSource } from '../src/common/stack-source.ts';

type Json = Record<string, unknown>;

/** Replies per `METHOD path` (404 otherwise) and records every request. */
class Transport {
  calls: { method: string; path: string; json: unknown }[] = [];
  replies = new Map<string, { status: number; body: string }>();
  set(method: string, path: string, body: unknown, status = 200) {
    this.replies.set(`${method} ${path}`, { status, body: JSON.stringify(body) });
  }
  request = async (method: string, path: string, json?: unknown) => {
    this.calls.push({ method, path, json });
    return this.replies.get(`${method} ${path}`) ?? { status: 404, body: '{"error":"not_found"}' };
  };
}

class Feed implements EventSource {
  live = new Set<{ onEvent: (e: StreamEvent) => void; onReload?: () => void }>();
  subscribe(onEvent: (e: StreamEvent) => void, onReload?: () => void): Cancel {
    const s = { onEvent, onReload };
    this.live.add(s);
    return () => { this.live.delete(s); };
  }
  push(data: unknown) { for (const s of this.live) s.onEvent({ event: 'stack', id: null, data: JSON.stringify(data) }); }
}

class Harness {
  transport = new Transport();
  feed = new Feed();
  now = 1_000_000_000;
  hidden = false;
  granted = true;
  sounds = 0;
  counts: number[] = [];
  posted: SystemNote[] = [];
  withdrawn: string[][] = [];
  pushes: Json[] = [];
  ids: string[][] = [];
  source = new StackSource({
    request: this.transport.request, avatarHidden: () => this.hidden, frontFullscreen: () => false,
    playSound: () => { this.sounds += 1; }, clock: () => this.now,
    notifier: { post: async (n) => { this.posted.push(n); return this.granted; }, withdraw: (ids) => { this.withdrawn.push(ids); } },
  });
  constructor() {
    this.source.onPush = (ids) => this.ids.push(ids);
    this.source.onCount = (n) => this.counts.push(n);
  }
  listen() {
    this.source.subscribe((e) => this.pushes.push(JSON.parse(e.data) as Json), () => {});
  }
  get cards(): Json[] { return this.source.snapshot().cards; }
  get history(): Json[] { return this.source.snapshot().history; }
  card(id: string): Json | undefined { return this.cards.find((c) => c.id === id); }
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const view = (cards: Json[], o: { notes?: string[]; pending?: number } = {}) => ({ cards, history: [], pending_count: o.pending ?? 0,
  notes: o.notes ?? [], now: 0 });
const approval = (id: string, mode = 'sound') => ({ id, kind: 'approval', at: 1, item: {}, presentation: { mode, system_note: false } });
const reminder = (id: string) => ({ id, kind: 'notice', variant: 'reminder', title: '交周报', at: 1, presentation: { mode: 'card', system_note: true,
  note: { kind: 'reminder', text: '交周报', session_id: null, trace_id: null, commitment_id: 'c1' } } });

test('agentd\'s stack: read at start, then each feed push; a new sounding card sounds once and the count follows', async () => {
  const h = new Harness();
  h.transport.set('GET', '/stack', view([approval('a1')], { pending: 1 }));
  h.source.start(h.feed);
  await flush();
  assert.equal(h.sounds, 1);
  assert.deepEqual(h.counts, [1]);
  assert.deepEqual(h.ids.at(-1), ['a1']);
  assert.equal(h.source.presents('a1'), true);
  h.feed.push(view([approval('a1'), approval('a2', 'card')], { pending: 2 }));
  assert.equal(h.sounds, 1, 'a1 was seen, a2 does not sound');
  h.feed.push(view([{ ...approval('a1'), outcome: { kind: 'elsewhere', at: 2 } }], { pending: 0 }));
  assert.equal(h.source.presents('a1'), false);
  assert.deepEqual(h.counts, [1, 2, 0]);
  // The pages get only the shell's own cards; agentd's reach them from agentd.
  h.listen();
  assert.deepEqual(h.pushes.at(-1), { now: h.now, cards: [], history: [] });
});

test('a stack read answered after a newer stack event or a newer read is dropped', async () => {
  const h = new Harness();
  const answers: ((cards: Json[]) => void)[] = [];
  h.transport.request = (method, path, json) => {
    h.transport.calls.push({ method, path, json });
    return new Promise((resolve) => { answers.push((cards) => resolve({ status: 200, body: JSON.stringify(view(cards, { pending: cards.length })) })); });
  };
  h.source = new StackSource({ request: h.transport.request, avatarHidden: () => false, frontFullscreen: () => false, playSound: () => {} });
  h.source.start(h.feed);
  assert.deepEqual(h.transport.calls, [{ method: 'GET', path: '/stack', json: undefined }], 'the shell\'s own read does not say a page watches');
  h.feed.push(view([approval('a1')], { pending: 1 }));
  answers[0]!([]);
  await flush();
  assert.deepEqual([h.cards.map((c) => c.id), h.source.pendingCount], [['a1'], 1]);
  for (const s of h.feed.live) { s.onReload!(); s.onReload!(); }
  answers[2]!([approval('a3')]);
  answers[1]!([approval('a2')]);
  await flush();
  assert.deepEqual(h.cards.map((c) => c.id), ['a3']);
});

test('while she is hidden a card agentd lets go to a notification is posted once, reported, and taken back once agentd drops it', async () => {
  const h = new Harness();
  h.hidden = true;
  h.source.start(h.feed);
  h.feed.push(view([reminder('rem-c1')]));
  await flush();
  assert.deepEqual(h.posted, [{ id: 'rem-c1', kind: 'reminder', text: '交周报', sound: false, sessionId: null, traceId: null, commitmentId: 'c1' }]);
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c1/presented', json: { posted: true } });
  assert.equal(h.source.notificationPath('rem-c1'), '/overview?focus=reminders');
  h.feed.push(view([reminder('rem-c1')]));
  h.feed.push(view([], { notes: ['rem-c1'] }));
  await flush();
  assert.equal(h.posted.length, 1);
  h.feed.push(view([], { notes: [] }));
  assert.deepEqual(h.withdrawn, [['rem-c1']]);
  // One the system would not show is reported so; while she shows nothing is posted.
  h.granted = false;
  h.feed.push(view([reminder('rem-c2')]));
  await flush();
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c2/presented', json: { posted: false } });
  h.hidden = false;
  h.feed.push(view([reminder('rem-c3')]));
  await flush();
  assert.equal(h.posted.length, 2);
  // A silent one leaves while she is hidden, with nothing posted.
  h.hidden = true;
  const silent = reminder('rem-c4');
  h.feed.push(view([{ ...silent, presentation: { ...silent.presentation, mode: 'silent' } }]));
  await flush();
  assert.equal(h.posted.length, 2);
  assert.deepEqual(h.transport.calls.at(-1), { method: 'POST', path: '/stack/cards/rem-c4/presented', json: { posted: true } });
});

test('agentd gone: its cards leave and its notifications are taken back; the shell\'s own stay, marked offline, else the offline error', async () => {
  const h = new Harness();
  h.hidden = true;
  h.source.start(h.feed);
  h.feed.push(view([reminder('rem-c1')], { pending: 0 }));
  await flush();
  h.listen();
  h.source.addFailure('speech-failed', '语音播报失败');
  h.source.stop();
  assert.deepEqual(h.withdrawn.at(-1), ['rem-c1']);
  assert.deepEqual(h.cards.map((c) => c.id), ['speech-failed']);
  assert.equal(h.pushes.at(-1)!.offline, true);
  h.feed.push(view([approval('a9')]));
  assert.equal(h.card('a9'), undefined, 'a stopped source takes no stack');
  h.now += 30_000;
  h.source.sweep();
  assert.deepEqual(h.pushes.at(-1), { error: { code: 'offline', detail: '后台服务未运行' } });
});

function panel(phase: ComputerUseActivity['phase'], o: Partial<ComputerUseActivity> = {}): ComputerUseActivity {
  return { phase, active: false, targetApp: null, action: '正在读取目标窗口的有限控件摘要', scopeChips: [], ...o };
}

test('computer use is a resident card that folds and goes to history when the session ends', () => {
  const h = new Harness();
  h.listen();
  h.source.setComputerUse(panel('disabled'));
  assert.equal(h.card('computer-use'), undefined);
  h.source.setComputerUse(panel('executing', { targetApp: '访达', action: '已移动 12 / 30 个文件', scopeChips: ['下载文件夹'] }));
  assert.deepEqual(h.card('computer-use'), { id: 'computer-use', kind: 'notice', variant: 'computer', title: '正在操作', phase: 'executing',
    target_app: '访达', target_title: null, action: '已移动 12 / 30 个文件', scopes: ['下载文件夹'], at: h.now });
  // The hud shows it, and it waits on no one.
  assert.deepEqual(h.ids.at(-1), ['computer-use']);
  assert.equal(h.source.pendingCount, 0);
  const at = h.now;
  // No lifetime: it stays however long the session runs.
  h.now += 3_600_000;
  h.source.sweep();
  assert.ok(h.card('computer-use'));
  // 收起 folds it; a later state keeps the fold and the arrival time.
  h.source.collapse('computer-use');
  h.source.setComputerUse(panel('verifying', { targetApp: '访达' }));
  assert.equal(h.card('computer-use')!.collapsed, true);
  assert.equal(h.card('computer-use')!.phase, 'verifying');
  assert.equal(h.card('computer-use')!.title, '正在检查结果');
  assert.equal(h.card('computer-use')!.at, at);
  // Between two acts of one task it keeps showing the last.
  h.source.setComputerUse(panel('ready', { active: true }));
  assert.equal(h.card('computer-use')?.phase, 'verifying');
  h.source.setComputerUse(panel('completed'));
  assert.equal(h.card('computer-use'), undefined);
  assert.equal(h.history[0]!.title, '电脑操作');
  assert.deepEqual(h.ids.at(-1), []);
  h.source.setComputerUse(null);
  assert.equal(h.history.length, 1);
});

test('a refusal while the task goes on titles the computer use card 操作未完成 with what the host said, until the task ends', () => {
  const h = new Harness();
  h.listen();
  h.source.setComputerUse(panel('executing', { active: true, targetApp: '记事本', action: '正在操作：点击' }));
  const at = h.now;
  h.now += 1_000;
  const said = '有两个同名窗口，无法确定要操作哪一个，请先选择窗口';
  h.source.setComputerUse(panel('failed', { active: true, targetApp: '记事本', action: said }));
  assert.deepEqual(h.card('computer-use'), { id: 'computer-use', kind: 'notice', variant: 'computer', title: '操作未完成', phase: 'failed',
    target_app: '记事本', target_title: null, action: said, scopes: [], at });
  h.source.setComputerUse(panel('ready', { active: true }));
  assert.equal(h.card('computer-use')?.action, said, 'between acts it keeps the refusal');
  h.source.setComputerUse(panel('failed', { action: said }));
  assert.equal(h.card('computer-use'), undefined);
  assert.equal(h.history[0]!.title, '电脑操作');
});

test('the recognition model ask stays until 下载 or 以后再说, its result leaves like the others', () => {
  const h = new Harness();
  h.listen();
  let downloads = 0;
  h.source.onVoiceDownload = () => { downloads += 1; };
  // The card keeps its arrival time through its phases.
  const at = h.now;
  h.source.setVoiceHint({ kind: 'downloadAsk', bytes: 239_549_735, source: 'huggingface.co' });
  assert.deepEqual(h.card('voice-hint'), { id: 'voice-hint', kind: 'notice', variant: 'voice', phase: 'download_ask',
    title: '需要下载语音识别模型', text: '约 240 MB（来源：Hugging Face），下载完成后即可使用按住语音输入。', at });
  assert.equal(voiceCard({ kind: 'downloadAsk', bytes: null, source: 'apple' }).text, '由 Apple 提供（大小由系统决定），下载完成后即可使用按住语音输入。');
  assert.equal(voiceCard({ kind: 'downloadAsk', bytes: 1_200_000_000, source: 'huggingface.co' }).text,
    '约 1.2 GB（来源：Hugging Face），下载完成后即可使用按住语音输入。');
  h.now += 600_000;
  h.source.sweep();
  h.source.setVoiceHint(null);
  assert.equal(h.card('voice-hint')!.phase, 'download_ask', 'it stays until the user acts');
  // 下载 reaches push-to-talk through the stack's decision.
  h.source.decide('voice-hint', { kind: 'download' });
  assert.equal(downloads, 1);
  h.source.setVoiceHint({ kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: 239.549735 });
  assert.throws(() => h.source.decide('voice-hint', { kind: 'download' }), /download does not fit/);
  h.source.setVoiceHint({ kind: 'downloadFailed', reason: '下载没有完成' });
  assert.deepEqual(h.card('voice-hint'), { id: 'voice-hint', kind: 'notice', variant: 'voice', phase: 'download_failed',
    title: '语音识别模型下载失败', text: '下载没有完成', at });
  h.now += 600_000;
  h.source.sweep();
  assert.equal(h.card('voice-hint')!.phase, 'download_failed');
  h.source.decide('voice-hint', { kind: 'download' });
  assert.equal(downloads, 2, '重试');
  h.source.setVoiceHint({ kind: 'downloaded' });
  assert.deepEqual(h.card('voice-hint'), { id: 'voice-hint', kind: 'notice', variant: 'voice', phase: 'downloaded', title: '已下载',
    text: '语音识别模型已就绪，按住快捷键即可语音输入', at });
  h.now += 2_500;
  h.source.sweep();
  assert.equal(h.card('voice-hint'), undefined);
  assert.equal(h.history[0]!.title, '已下载');
  // 以后再说 sends the ask to history.
  h.source.setVoiceHint({ kind: 'downloadAsk', bytes: null, source: 'apple' });
  h.source.collapse('voice-hint');
  assert.equal(h.card('voice-hint'), undefined);
  assert.equal(h.history[0]!.title, '需要下载语音识别模型');
  assert.throws(() => h.source.collapse('voice-hint'), /no card voice-hint/);
});

test('a drop is a card of its paths names handles and kinds only', () => {
  const h = new Harness();
  h.listen();
  h.source.addDrop([{ kind: 'file', path: '/Users/someone/Desktop/周报.md', handle: 'H1' }, { kind: 'file', path: '/Users/someone/Desktop/a.png', handle: 'H2' },
    { kind: 'url', url: 'https://example.com/a' }, { kind: 'text', text: '记得带伞' }], true);
  const id = (h.pushes.at(-1)!.cards as Json[])[0]!.id as string;
  assert.equal(id, `drop-${h.now}`);
  assert.deepEqual(h.card(id), { id, kind: 'notice', variant: 'drop', title: '拖给角色 · 4 项', truncated: true, at: h.now, items: [
    { kind: 'file', path: '/Users/someone/Desktop/周报.md', name: '周报.md', handle: 'H1' },
    { kind: 'file', path: '/Users/someone/Desktop/a.png', name: 'a.png', handle: 'H2' },
    { kind: 'url', url: 'https://example.com/a' }, { kind: 'text', text: '记得带伞' }] });
  // It waits for an action or 关闭.
  h.now += 3_600_000;
  h.source.sweep();
  assert.ok(h.card(id));
  h.source.collapse(id);
  assert.equal(h.card(id), undefined);
  assert.equal(h.history[0]!.title, '拖给角色 · 4 项');
});

test('the voice model cards are in the display language they show in, and change with it', async () => {
  const h = new Harness();
  h.listen();
  try {
    await i18n.changeLanguage('en');
    h.source.setVoiceBase({ reason: 'base_absent', bytes_total: 2_600_000_000, sources: ['github.com', 'huggingface.co'] });
    h.source.setVoiceHint({ kind: 'downloadAsk', bytes: 239_549_735, source: 'huggingface.co' });
    assert.deepEqual([h.card('voice-base')!.title, h.card('voice-base')!.text, h.card('voice-hint')!.title],
      ['Download Voice Synthesis Model', 'About 2.6 GB, from GitHub, Hugging Face. Until then the Operator replies in text only.',
        'Download Speech Recognition Model']);
    const pushes = h.pushes.length;
    await i18n.changeLanguage('ja');
    assert.deepEqual([h.card('voice-base')!.title, h.card('voice-hint')!.title], ['音声合成モデルのダウンロードが必要です', '音声認識モデルのダウンロードが必要です']);
    assert.ok(h.pushes.length > pushes, 'the pages get the cards again');
    // Closing the ask still keeps that ask away.
    h.source.collapse('voice-base');
    h.source.setVoiceBase({ reason: 'base_absent', bytes_total: 2_600_000_000, sources: ['github.com', 'huggingface.co'] });
    assert.equal(h.card('voice-base'), undefined);
  } finally {
    await i18n.changeLanguage('zh-Hans');
  }
});
