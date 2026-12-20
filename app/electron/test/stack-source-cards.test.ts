// The stack's question, reminder, delivery, coding review, voice hint and drop cards, the resume notice, and the poll's
// system pause (src/common/stack-source.ts, src/common/stack-cards.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Cancel, EventSource, StreamEvent } from '../src/common/page.ts';
import { voiceCard } from '../src/common/stack-cards.ts';
import { type Notify, type SystemNote, StackDecisions, StackSource } from '../src/common/stack-source.ts';

type Json = Record<string, unknown>;
const DID = 'delivery-0123456789abcdef0123456789abcdef';
const COMMITMENTS = '/commitments?state=armed&state=triggered&state=fulfilled&state=cancelled';

/** Replies per `METHOD path` (404 otherwise) and records every request. */
class Transport {
  calls: { method: string; path: string; json: unknown }[] = [];
  replies = new Map<string, { status: number; body: string }>();
  failure: Error | null = null;
  /** While set, a presented receipt's reply waits for it. */
  gate: Promise<void> | null = null;
  /** The next request of each `METHOD path` here answers as agentd did when it came, once the promise resolves. */
  holds = new Map<string, Promise<void>>();
  set(method: string, path: string, body: unknown, status = 200) {
    this.replies.set(`${method} ${path}`, { status, body: JSON.stringify(body) });
  }
  count(method: string, path: string) { return this.calls.filter((c) => c.method === method && c.path === path).length; }
  request = async (method: string, path: string, json?: unknown) => {
    this.calls.push({ method, path, json });
    if (this.failure) throw this.failure;
    if (this.gate && path.endsWith('/presented')) await this.gate;
    const reply = this.replies.get(`${method} ${path}`) ?? { status: 404, body: '{"error":"not_found"}' };
    const hold = this.holds.get(`${method} ${path}`);
    this.holds.delete(`${method} ${path}`);
    if (hold) await hold;
    return reply;
  };
}

class Feed implements EventSource {
  live = new Set<{ onEvent: (e: StreamEvent) => void; onReload?: () => void }>();
  subscribe(onEvent: (e: StreamEvent) => void, onReload?: () => void): Cancel {
    const s = { onEvent, onReload };
    this.live.add(s);
    return () => { this.live.delete(s); };
  }
  push(event: string, data: string) { for (const s of this.live) s.onEvent({ event, id: null, data }); }
}

class Harness {
  transport = new Transport();
  feed = new Feed();
  now = 1_000_000_000;
  notify: Notify = { modes: { done: 'card', waiting: 'card', error: 'card', brief: 'card', reminder: 'card' }, systemNotifications: true };
  hidden = false;
  fullscreen = false;
  /** What the notifier reports for each post: false is permission denied. */
  granted = true;
  posted: SystemNote[] = [];
  sounds = 0;
  pushes: Json[] = [];
  ids: string[][] = [];
  source = new StackSource({
    request: this.transport.request, notify: () => this.notify, avatarHidden: () => this.hidden, frontFullscreen: () => this.fullscreen,
    playSound: () => { this.sounds += 1; }, clock: () => this.now,
    notifier: { post: async (n) => { this.posted.push(n); return this.granted; }, withdraw: () => {} },
  });
  constructor() {
    this.transport.set('GET', '/approvals', { approvals: [] });
    this.transport.set('GET', '/tasks', { tasks: [] });
    this.transport.set('GET', '/agent/interactions', { requests: [] });
    this.transport.set('GET', '/agent/tasks?limit=50', { tasks: [], next_cursor: null });
    this.transport.set('GET', COMMITMENTS, { commitments: [] });
    this.source.onPush = (ids) => this.ids.push(ids);
  }
  listen() { this.source.subscribe((e) => this.pushes.push(JSON.parse(e.data) as Json), () => {}); }
  get cards(): Json[] { return this.source.snapshot().cards; }
  get history(): Json[] { return this.source.snapshot().history; }
  card(id: string): Json | undefined { return this.cards.find((c) => c.id === id); }
  item(id: string): Json | undefined { return this.card(id)?.item as Json | undefined; }
  get postedIds() { return this.posted.map((n) => n.id); }
  get seen() { return this.transport.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/seen')).map((c) => c.path).sort(); }
  get posts() { return this.transport.calls.filter((c) => c.method === 'POST' && !c.path.endsWith('/presented')); }
  decisions(o: { confirm?: (t: string) => boolean; click?: () => number | null; asked?: string[] } = {}) {
    return new StackDecisions(this.source, this.transport.request, async (t) => { o.asked?.push(t); return o.confirm?.(t) ?? true; },
      o.click ?? (() => null), () => this.now);
  }
  async load(o: { approvals?: Json[]; requests?: Json[]; tasks?: Json[]; coding?: Json[]; commitments?: Json[] }) {
    this.transport.set('GET', '/approvals', { approvals: o.approvals ?? [] });
    this.transport.set('GET', '/agent/interactions', { requests: o.requests ?? [] });
    this.transport.set('GET', '/agent/tasks?limit=50', { tasks: o.tasks ?? [] });
    this.transport.set('GET', '/tasks', { tasks: o.coding ?? [] });
    this.transport.set('GET', COMMITMENTS, { commitments: o.commitments ?? [] });
    await this.source.refresh();
  }
}

/** Polls `condition` for up to 2 s. */
async function until(condition: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(condition(), `${what} not met in 2 s`);
}
const pause = (n: number) => new Promise((r) => setTimeout(r, n));

function interaction(id = 'q1', o: { kind?: string; state?: string; revision?: number; expires?: number; questions?: Json[];
  preview?: string; danger?: [boolean, string | null]; answers?: string[] } = {}): Json {
  const data: Json = { questions: o.questions ?? [{ id: 'fmt', question: '用哪种格式？', options: [{ label: '表格', description: '按项目' }, { label: '列表' }] }],
    job_id: 'j1', character_id: 'voice_a' };
  if (o.preview !== undefined) data.preview_text = o.preview;
  if (o.danger) { data.dangerous = o.danger[0]; data.danger_rule = o.danger[1]; }
  if (o.answers) data.approval_answers = o.answers;
  return { request_id: id, run_id: 'r1', kind: o.kind ?? 'question', state: o.state ?? 'pending', revision: o.revision ?? 2, generation: 1, data,
    answer: null, created_at: 999_900.0, expires_at: o.expires ?? 0, conversation_id: 'c1' };
}

function delivery(o: { id?: string; revision?: number; state?: string; presented?: number } = {}): Json {
  return { delivery_id: o.id ?? DID, revision: o.revision ?? 5, generation: 2, state: o.state ?? 'produced', produced_at: 999_700.0,
    presented_at: o.presented ?? null, viewed_at: null, decided_at: null, summary: '按项目分组',
    artifacts: [{ artifact_id: 'f1', path: 'out/report.md', absolute_path: '/w/out/report.md', version: 1, sha256: 'ab', self_checked: true }],
    redacted: false, canonical_task_id: 'job:j1', run_id: 'r1' };
}

function taskRow(cid = 'job:j1', o: { job?: string | null; task?: string | null; state?: string; delivery?: Json } = {}): Json {
  return { canonical_task_id: cid, task_id: o.task ?? null, job_id: o.job === undefined ? 'j1' : o.job, run_id: 'r1', generation: 2, revision: 4,
    title: '整理周报', state: o.state ?? 'needs_review', verification_source: 'automatic_checks', redacted: false, created_at: 999_000.0,
    updated_at: 999_800.0, delivery: o.delivery ?? delivery() };
}

const commitment = (id = 'c1', text = '16:00 组会') => ({ id, text, revision: 2, due_at: 999_990.0, state: 'triggered' });

function reminderDue(seq: number, o: { origin?: string; ids?: string[]; silent?: boolean } = {}): string {
  const a: Json = { seq, level: 'P0', kind: 'reminder_due', headline: '提醒你：交报销单', detail: null, speak: true, gate: null, project: null,
    session_id: null, origin: o.origin ?? 'c-42' };
  a.commitment_revisions = Object.fromEntries((o.ids ?? [a.origin]).map((id) => [String(id), 2]));
  if (o.silent) a.silent = true;
  return JSON.stringify(a);
}

const roleQuestion = [{ id: 'decision', question: '是否允许这一次操作？', options: [{ label: '允许' }, { label: '拒绝' }] }];

// MARK: Questions

test('role approval carries the danger verdict', async () => {
  const h = new Harness();
  h.transport.set('GET', '/agent/interactions', { requests: [interaction('q1', { kind: 'approval', danger: [true, 'rm_recursive'] }),
    interaction('q2', { kind: 'approval', danger: [false, null] }), interaction('q3', { kind: 'approval' })] });
  await h.source.refresh();
  assert.equal(h.item('q1')!.dangerous, true);
  assert.equal(h.item('q1')!.danger_rule, 'rm_recursive');
  assert.equal(h.item('q2')!.dangerous, false);
  assert.equal(h.item('q2')!.danger_rule, undefined);
  // A row written before agentd sent the verdict.
  assert.equal(h.item('q3')!.dangerous, false);
});

test('an expired role approval leaves without a read', async () => {
  const h = new Harness();
  h.transport.set('GET', '/agent/interactions', { requests: [interaction('q2', { kind: 'approval', expires: 1_000_030 })] });
  await h.source.refresh();
  assert.equal(h.source.pendingCount, 1);
  h.now += 30_000;
  h.source.sweep();
  assert.equal(h.card('q2')!.receipt, '已过期');
  assert.equal(h.source.pendingCount, 0);
  h.now += 9_000;
  h.source.sweep();
  assert.equal(h.card('q2'), undefined);
  assert.equal((h.history[0]!.card as Json).id, 'q2');
});

test('answer sends the revision and every question', async () => {
  const h = new Harness();
  await h.load({ requests: [interaction('q1')] });
  h.transport.set('POST', '/agent/interactions/q1/answer', { state: 'answered', resume_required: false });
  const d = h.decisions();
  await assert.rejects(d.decide('q1', { kind: 'answer', expected_version: 2, answers: { other: ['表格'] } }), { code: 'invalid_args' });
  await assert.rejects(d.decide('q1', { kind: 'answer', expected_version: 2, answers: { fmt: [] } }), { code: 'invalid_args' });
  await assert.rejects(d.decide('q1', { kind: 'answer', expected_version: 2, answers: { fmt: ['  '] } }), { code: 'invalid_args' });
  await assert.rejects(d.decide('q1', { kind: 'answer', expected_version: 1, answers: { fmt: ['表格'] } }), { code: 'stale' });
  assert.equal(h.posts.length, 0);
  await d.decide('q1', { kind: 'answer', expected_version: 2, answers: { fmt: ['表格'] } });
  assert.equal(h.posts[0]!.path, '/agent/interactions/q1/answer');
  assert.deepEqual(h.posts[0]!.json, { expected_version: 2, answers: { fmt: ['表格'] } });
  assert.equal(h.card('q1')!.receipt, '已回答');
  assert.equal(h.card('resume-q1'), undefined);
});

test('a role approval takes the options it offers: 本对话都允许 goes to agentd and gets its own receipt', async () => {
  const offered = [{ ...roleQuestion[0]!, options: [{ label: '允许' }, { label: '本对话都允许' }, { label: '拒绝' }] }];
  const h = new Harness();
  await h.load({ requests: [interaction('q2', { kind: 'approval', expires: 1_000_030, questions: offered, danger: [false, null],
    answers: ['allow', 'allow_session', 'deny'] }),
    interaction('q3', { kind: 'approval', expires: 1_000_030, questions: roleQuestion, danger: [false, null] })] });
  h.transport.set('POST', '/agent/interactions/q2/answer', { state: 'answered', resume_required: false });
  const d = h.decisions();
  await assert.rejects(d.decide('q3', { kind: 'answer', expected_version: 2, answers: { decision: ['本对话都允许'] } }), { code: 'invalid_args' },
    'not offered on this card');
  await d.decide('q2', { kind: 'answer', expected_version: 2, answers: { decision: ['本对话都允许'] } });
  assert.deepEqual(h.posts.map((p) => [p.path, p.json]), [['/agent/interactions/q2/answer', { expected_version: 2, answers: { decision: ['本对话都允许'] } }]]);
  assert.deepEqual(h.card('q2')!.outcome, { kind: 'approved', at: h.now, text: '已允许（本对话）' });
});

test('a dangerous role allow always asks natively', async () => {
  const h = new Harness();
  await h.load({ requests: [interaction('q2', { kind: 'approval', expires: 1_000_030, questions: roleQuestion, preview: 'rm -rf build',
    danger: [true, 'rm_recursive'] })] });
  h.transport.set('POST', '/agent/interactions/q2/answer', { state: 'answered', resume_required: false });
  const allow = { kind: 'answer', expected_version: 2, answers: { decision: ['允许'] } };
  const confirmed = { ...allow, confirmed: true };
  const asked: string[] = [];
  let yes = false;
  const d = h.decisions({ asked, confirm: () => yes, click: () => h.now - 500 });
  // A fresh region click is no confirmation of a dangerous call, with or without the card's own second click.
  await assert.rejects(d.decide('q2', allow), { code: 'declined' });
  assert.equal(asked.length, 1);
  assert.ok(asked[0]!.includes('rm -rf build'));
  await assert.rejects(d.decide('q2', confirmed), { code: 'declined' });
  assert.equal(asked.length, 2);
  assert.equal(h.posts.length, 0);
  yes = true;
  await d.decide('q2', confirmed);
  assert.equal(asked.length, 3);
  assert.deepEqual(h.posts[0]!.json, { expected_version: 2, answers: { decision: ['允许'] } }, 'agentd gets the answer only');
  assert.deepEqual(h.card('q2')!.outcome, { kind: 'approved', at: h.now, text: '已批准' });
});

test('cancel question dismisses that revision and a cancelled question leaves without a feed event', async () => {
  const h = new Harness();
  await h.load({ requests: [interaction('q1')] });
  assert.equal(h.source.pendingCount, 1);
  h.transport.set('POST', '/agent/interactions/q1/dismiss', { ok: true });
  h.transport.set('GET', '/agent/interactions', { requests: [] });
  await h.decisions().decide('q1', { kind: 'cancel-question', expected_version: 2 });
  assert.equal(h.posts[0]!.path, '/agent/interactions/q1/dismiss');
  assert.deepEqual(h.posts[0]!.json, { expected_version: 2 });
  assert.equal(h.source.pendingCount, 0);
  await until(() => h.card('q1') === undefined, 'q1 gone');
  assert.equal(h.history[0]!.title, '已取消这个请求');
});

// MARK: Usage

// MARK: Reminders

test('a due reminder is one card whichever of announce and list comes first', async () => {
  const h = new Harness();
  h.transport.set('GET', COMMITMENTS, { commitments: [commitment('c-42', '交报销单')] });
  assert.equal(h.source.announce(reminderDue(9)), true);
  await h.source.refresh();
  assert.equal(h.cards.filter((c) => c.commitment_id === 'c-42').length, 1);
  h.transport.set('GET', COMMITMENTS, { commitments: [commitment('c-43', '交报销单')] });
  await h.source.refresh();
  assert.equal(h.source.announce(reminderDue(10, { origin: 'c-43' })), true);
  assert.equal(h.cards.filter((c) => c.commitment_id === 'c-43').length, 1);
});

test('a reminder nothing shows is not seen', async () => {
  const h = new Harness();
  h.listen();
  h.notify.modes.reminder = 'silent';
  assert.equal(h.source.announce(reminderDue(9)), true);
  h.notify.modes.reminder = 'card';
  h.hidden = true;
  h.notify.systemNotifications = false;
  assert.equal(h.source.announce(reminderDue(10, { origin: 'c-43' })), false);
  await h.source.refresh();
  assert.deepEqual(h.seen, []);
});

test('a failed seen retries with its original firing on refresh, and snoozing allows another notification', async () => {
  const h = new Harness();
  h.hidden = true;
  const seen = '/commitments/c1/seen';
  h.transport.set('GET', COMMITMENTS, { commitments: [commitment()] });
  h.transport.set('POST', seen, {}, 503);
  await h.source.refresh();
  await pause(0);
  h.transport.set('POST', seen, {});
  await h.source.refresh();
  await h.source.refresh();
  assert.deepEqual(h.postedIds, ['rem-c1']);
  h.transport.set('GET', COMMITMENTS, { commitments: [{ ...commitment(), revision: 4 }] });
  await h.source.refresh();
  await until(() => h.seen.length === 3, 'seen after snooze');
  assert.deepEqual(h.transport.calls.filter(c => c.path === seen).map(c => c.json), [{ revision: 2 }, { revision: 2 }, { revision: 4 }]);
  assert.deepEqual(h.postedIds, ['rem-c1', 'rem-c1']);
});

test('a hidden reminder follows the reminder notify setting', async () => {
  const h = new Harness();
  h.hidden = true;
  h.notify.modes.reminder = 'silent';
  h.transport.set('GET', COMMITMENTS, { commitments: [commitment()] });
  await h.source.refresh();
  assert.deepEqual(h.posted, [], 'a reminder is P3, not an approval');
});

// MARK: Deliveries

test('review card carries the delivery revision and reports presented once', async () => {
  const h = new Harness();
  h.transport.set('GET', '/agent/tasks?limit=50', { tasks: [taskRow()] });
  h.transport.set('POST', `/agent/deliveries/${DID}/presented`, { delivery: delivery({ revision: 6, state: 'presented', presented: 1_000_000 }) });
  h.listen();
  await h.source.refresh();
  const card = h.card(`r-${DID}`)!;
  assert.equal(card.kind, 'review');
  assert.equal(card.source, 'delivery');
  const item = card.item as Json;
  assert.equal(item.task_id, 'job:j1');
  assert.equal(item.delivery_id, DID);
  assert.equal(item.generation, 2);
  assert.equal(item.verification_source, 'auto');
  assert.equal(item.title, '整理周报 v1', 'a runtime generation is not a delivery version');
  const d = card.delivery as Json;
  assert.equal(d.produced_at, 999_700_000);
  assert.equal((d.artifacts as Json[])[0]!.name, 'report.md');
  await until(() => h.transport.count('POST', `/agent/deliveries/${DID}/presented`) === 1, 'presented');
  assert.deepEqual(h.transport.calls.find((c) => c.path.endsWith('/presented'))!.json, { expected_revision: 5, generation: 2 });
  // The receipt's delivery is the record now, so a decision names revision 6.
  await until(() => h.item(`r-${DID}`)?.revision === 6, 'revision 6');
  await h.source.refresh();
  assert.equal(h.transport.count('POST', `/agent/deliveries/${DID}/presented`), 1);
  assert.equal(h.item(`r-${DID}`)?.revision, 6, 'a read that still lists revision 5 does not replace the receipt');
  assert.equal(h.source.pendingCount, 1);
});

test('a read that ends after a newer one does not take back the delivery card the newer one found', async () => {
  const h = new Harness();
  h.listen();
  let release = () => {};
  h.transport.holds.set('GET /agent/tasks?limit=50', new Promise((r) => { release = r; }));
  const older = h.source.refresh();
  await until(() => h.transport.count('GET', '/agent/tasks?limit=50') === 1, 'the older read out');
  h.transport.set('GET', '/agent/tasks?limit=50', { tasks: [taskRow('job:j1', { state: 'failed' })] });
  await h.source.refresh();
  assert.ok(h.card(`d-${DID}`));
  release();
  await older;
  assert.ok(h.card(`d-${DID}`), 'still on the stack');
  await h.source.refresh();
  assert.ok(h.card(`d-${DID}`), 'and not retired');
});

test('presented waits for a page to show the card', async () => {
  const h = new Harness();
  h.transport.set('GET', '/agent/tasks?limit=50', { tasks: [taskRow()] });
  await h.source.refresh();
  await h.source.refresh();
  assert.ok(h.card(`r-${DID}`));
  assert.equal(h.transport.count('POST', `/agent/deliveries/${DID}/presented`), 0);
  h.listen();
  await until(() => h.transport.count('POST', `/agent/deliveries/${DID}/presented`) === 1, 'presented');
});

test('deliveries are read past the first page', async () => {
  const h = new Harness();
  h.transport.set('GET', '/agent/tasks?limit=50', { tasks: [], next_cursor: 'eyJ2IjoxfQ==' });
  h.transport.set('GET', '/agent/tasks?limit=50&cursor=eyJ2IjoxfQ%3D%3D', { tasks: [taskRow()], next_cursor: null });
  await h.source.refresh();
  assert.ok(h.card(`r-${DID}`));
});

test('a delivery whose system notification was not added takes its card on the stack', async () => {
  const h = new Harness();
  h.hidden = true;
  h.granted = false;
  h.transport.set('GET', '/agent/tasks?limit=50', { tasks: [taskRow('job:j1', { state: 'failed' })] });
  await h.source.refresh();
  assert.deepEqual(h.postedIds, [`d-${DID}`]);
  await until(() => h.card(`d-${DID}`) !== undefined, 'the card');
  await h.source.refresh();
  assert.ok(h.card(`d-${DID}`));
  assert.equal(h.posted.length, 1, 'posted once');
});

const reviewDecision = (kind: string, o: { revision?: number; note?: string; task?: string } = {}): Json => ({ kind, task_id: o.task ?? 'job:j1',
  delivery_id: DID, expected_revision: o.revision ?? 5, generation: 2, ...(o.note !== undefined ? { note: o.note } : {}) });
const presentedRow = (cid = 'job:j1', o: { job?: string | null; task?: string | null } = {}) =>
  taskRow(cid, { ...o, delivery: delivery({ state: 'presented', presented: 999_800 }) });

test('accept sends the delivery revision', async () => {
  const h = new Harness();
  await h.load({ tasks: [presentedRow()] });
  h.transport.set('POST', '/agent/tasks/job%3Aj1/accept', { task: {}, delivery: {} });
  const d = h.decisions();
  await assert.rejects(d.decide(`r-${DID}`, reviewDecision('accept', { revision: 4 })), { code: 'stale' });
  await assert.rejects(d.decide(`r-${DID}`, { ...reviewDecision('accept'), delivery_id: 'delivery-ffffffffffffffffffffffffffffffff' }),
    { code: 'invalid_args' });
  await d.decide(`r-${DID}`, reviewDecision('accept'));
  assert.equal(h.posts[0]!.path, '/agent/tasks/job%3Aj1/accept');
  assert.deepEqual(h.posts[0]!.json, { expected_revision: 5, generation: 2, delivery_id: DID });
  assert.equal(h.card(`r-${DID}`)!.receipt, '已接受当前版本');
});

test('reject with a note continues a ledger task', async () => {
  const h = new Harness();
  await h.load({ tasks: [presentedRow('task:t5', { job: null, task: 't5' })] });
  h.transport.set('POST', '/agent/tasks/task%3At5/reject', { task: {}, delivery: {} });
  h.transport.set('POST', '/tasks/t5/continue', { ok: true });
  await h.decisions().decide(`r-${DID}`, reviewDecision('reject', { note: '补上测试', task: 'task:t5' }));
  assert.deepEqual(h.posts.map((c) => c.path), ['/agent/tasks/task%3At5/reject', '/tasks/t5/continue']);
  assert.deepEqual(h.posts[1]!.json, { text: '补上测试' });
});

test('an empty note rejects only and a note that does not arrive is partial', async () => {
  const h = new Harness();
  await h.load({ tasks: [presentedRow()] });
  h.transport.set('POST', '/agent/tasks/job%3Aj1/reject', { task: {}, delivery: {} });
  await h.decisions().decide(`r-${DID}`, reviewDecision('reject', { note: '   ' }));
  assert.deepEqual(h.posts.map((c) => c.path), ['/agent/tasks/job%3Aj1/reject']);
  assert.equal(h.card(`r-${DID}`)!.receipt, '已驳回');

  const p = new Harness();
  await p.load({ tasks: [presentedRow()] });
  p.transport.set('POST', '/agent/tasks/job%3Aj1/reject', { task: {}, delivery: {} });
  p.transport.set('POST', '/agent/jobs/j1/resume', { error: 'job_not_resumable' }, 409);
  await assert.rejects(p.decisions().decide(`r-${DID}`, reviewDecision('reject', { note: '按项目分组' })),
    { code: 'partial', detail: 'job_not_resumable' });
  assert.equal(p.card(`r-${DID}`)!.receipt, '已驳回：按项目分组');
});

// MARK: Coding reviews

// MARK: Native cards

test('the recognition model ask stays until 下载 or 以后再说, its result leaves like the others', async () => {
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
  await h.decisions().decide('voice-hint', { kind: 'download' });
  assert.equal(downloads, 1);
  h.source.setVoiceHint({ kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: 239.549735 });
  await assert.rejects(h.decisions().decide('voice-hint', { kind: 'download' }), /download does not fit/);
  h.source.setVoiceHint({ kind: 'downloadFailed', reason: '下载没有完成' });
  assert.deepEqual(h.card('voice-hint'), { id: 'voice-hint', kind: 'notice', variant: 'voice', phase: 'download_failed',
    title: '语音识别模型下载失败', text: '下载没有完成', at });
  h.now += 600_000;
  h.source.sweep();
  assert.equal(h.card('voice-hint')!.phase, 'download_failed');
  await h.decisions().decide('voice-hint', { kind: 'download' });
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
  assert.ok(h.source.collapse('voice-hint'));
  assert.equal(h.card('voice-hint'), undefined);
  assert.equal(h.history[0]!.title, '需要下载语音识别模型');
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
  assert.ok(h.source.collapse(id));
  assert.equal(h.card(id), undefined);
  assert.equal(h.history[0]!.title, '拖给角色 · 4 项');
});

// MARK: System pause

function polled(every: number) {
  const transport = new Transport();
  transport.set('GET', '/approvals', { approvals: [] });
  transport.set('GET', '/tasks', { tasks: [] });
  const source = new StackSource({ request: transport.request, notify: () => ({ modes: {}, systemNotifications: false }), avatarHidden: () => false,
    frontFullscreen: () => false, playSound: () => {}, pollInterval: every });
  return { transport, source, polls: () => transport.count('GET', '/approvals') };
}

test('nothing is polled while system paused', async () => {
  const { transport, source, polls } = polled(20);
  source.start(null);
  try {
    await until(() => polls() >= 3, 'three polls');
    source.setSystemPaused(true);
    await pause(60);
    const paused = polls();
    await pause(200);
    assert.equal(polls(), paused, 'no /approvals or /tasks while locked or asleep');
    assert.equal(transport.count('GET', '/tasks'), paused);
  } finally {
    source.stop();
  }
});
