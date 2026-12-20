// The stack's approval and announcement cards (src/common/stack-source.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComputerUseActivity } from '../src/common/computer-control.ts';
import { type Notify, StackDecisions, StackSource } from '../src/common/stack-source.ts';

type Json = Record<string, unknown>;

/** Replies per `METHOD path` (404 otherwise) and records every request. */
class Transport {
  calls: { method: string; path: string; json: unknown }[] = [];
  replies = new Map<string, { status: number; body: string }>();
  failure: Error | null = null;
  set(method: string, path: string, body: unknown, status = 200) {
    this.replies.set(`${method} ${path}`, { status, body: JSON.stringify(body) });
  }
  request = async (method: string, path: string, json?: unknown) => {
    this.calls.push({ method, path, json });
    if (this.failure) throw this.failure;
    return this.replies.get(`${method} ${path}`) ?? { status: 404, body: '{"error":"not_found"}' };
  };
}

class Harness {
  transport = new Transport();
  now = 1_000_000_000;
  notify: Notify = { modes: { done: 'card', waiting: 'card', error: 'card', brief: 'card', reminder: 'card' } };
  hidden = false;
  sounds = 0;
  pushes: Json[] = [];
  ids: string[][] = [];
  source = new StackSource({
    request: this.transport.request, notify: () => this.notify, avatarHidden: () => this.hidden, frontFullscreen: () => false,
    playSound: () => { this.sounds += 1; }, clock: () => this.now,
  });
  constructor() {
    this.transport.set('GET', '/approvals', { approvals: [] });
    this.source.onPush = (ids) => this.ids.push(ids);
  }
  listen() {
    this.source.subscribe((e) => this.pushes.push(JSON.parse(e.data) as Json), () => {});
  }
  get cards(): Json[] { return this.source.snapshot().cards as Json[]; }
  get history(): Json[] { return this.source.snapshot().history as Json[]; }
  card(id: string): Json | undefined { return this.cards.find((c) => c.id === id); }
}

function approval(o: { id?: string; generation?: number; dangerous?: boolean; options?: string[]; left?: number } = {}): Json {
  const options = o.options ?? ['allow', 'deny'];
  return {
    request_id: o.id ?? 'a1', generation: o.generation ?? 3, display_session: 'own:c07a1b2c3d4e', source: 'claude', session_id: 's-1',
    agent_id: null, tool_name: 'Bash', tool_summary: 'rm -rf build', kind: 'tool', dispatch: null, summary_truncated: false,
    summary_length: 12, content_preview: null, cwd: '/repo', dangerous: o.dangerous ?? false, danger_rule: o.dangerous ? 'rm_rf' : null,
    options, session_scope: options.includes('allow_session') ? { kind: 'rule', detail: 'Bash(rm:*)' } : null, status: 'pending',
    created_at: 999_995.0, window_s: 55, seconds_left: o.left ?? 50,
  };
}

function announce(seq: number, o: { level?: string; state?: string | null; kind?: string; origin?: string } = {}): string {
  const a: Json = { seq, level: o.level ?? 'P2', kind: o.kind ?? 'task', headline: '周报整理好了', detail: '3 个文件', speak: false, gate: null,
    project: null, session_id: 's-1' };
  if (o.state !== null) a.state = o.state ?? 'terminal';
  if (o.origin !== undefined) a.origin = o.origin;
  return JSON.stringify(a);
}

test('a 409 plugin_off reply is treated as absent, clearing stale cards without marking offline', async () => {
  const h = new Harness();
  h.listen();
  h.transport.set('GET', '/approvals', { approvals: [approval()] });
  await h.source.refresh();
  assert.equal(h.source.pendingCount, 1);
  h.transport.set('GET', '/approvals', { error: 'plugin_off', plugin: 'coding_sessions' }, 409);
  await h.source.refresh();
  assert.equal(h.source.pendingCount, 0);
  assert.equal(h.pushes.at(-1)?.offline, undefined);
});

test('a silent mode shows no card; while she is hidden nothing shows', () => {
  const h = new Harness();
  h.notify = { modes: { ...h.notify.modes, brief: 'silent' } };
  assert.equal(h.source.announce(announce(1, { state: 'progress' })), true);
  assert.equal(h.card('announce-1'), undefined);
  h.notify = { modes: { ...h.notify.modes, brief: 'card' } };
  h.hidden = true;
  assert.equal(h.source.announce(announce(2, { state: 'progress' })), false);
  assert.equal(h.card('announce-2'), undefined);
});

test('the first stop drops agentd\'s cards and keeps the shell\'s, pushed marked offline', async () => {
  const h = new Harness();
  h.transport.set('GET', '/approvals', { approvals: [approval()] });
  await h.source.refresh();
  h.source.setAvatarLoading({ kind: 'loading', character: 'c', title: '正在加载角色' });
  h.listen();
  h.source.stop();
  const last = h.pushes.at(-1)!;
  assert.equal(last.offline, true);
  assert.deepEqual((last.cards as Json[]).map((c) => c.id), ['avatar-loading']);
  assert.equal(h.source.pendingCount, 0);
});

test('a malformed /approvals row is a failed read: the cards stay, polling and requestRefresh go on', async () => {
  const transport = new Transport();
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => { rejections.push(e); };
  process.on('unhandledRejection', onRejection);
  const source = new StackSource({ request: transport.request, notify: () => ({ modes: {} }), avatarHidden: () => false,
    frontFullscreen: () => false, playSound: () => {}, pollInterval: 10 });
  const reads = () => transport.calls.filter((c) => c.path === '/approvals').length;
  const ids = () => source.snapshot().cards.map((c) => c.id);
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    return ok();
  };
  try {
    transport.set('GET', '/approvals', { approvals: [approval()] });
    source.start(null);
    assert.ok(await until(() => ids().includes('a1')));
    transport.set('GET', '/approvals', { approvals: [null] });
    const before = reads();
    assert.ok(await until(() => reads() >= before + 3), 'polling stopped after the malformed row');
    source.requestRefresh();
    assert.deepEqual(ids(), ['a1']);
    transport.set('GET', '/approvals', { approvals: [approval({ id: 'a2' })] });
    assert.ok(await until(() => ids().includes('a2')), `${ids()}`);
    const after = transport.calls.length;
    source.requestRefresh();
    assert.ok(await until(() => transport.calls.slice(after).some((c) => c.path === '/agent/interactions')), 'requestRefresh stayed stuck');
    assert.deepEqual(rejections, []);
  } finally {
    source.stop();
    process.off('unhandledRejection', onRejection);
  }
});

test('allow sends the decision with the card generation and settles the card', async () => {
  const h = new Harness();
  h.transport.set('GET', '/approvals', { approvals: [approval()] });
  await h.source.refresh();
  h.transport.set('POST', '/approvals/a1/decision', { ok: true });
  const decisions = new StackDecisions(h.source, h.transport.request, async () => true, () => null, () => h.now);
  await decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 3 });
  const call = h.transport.calls.find((c) => c.method === 'POST')!;
  assert.deepEqual(call.json, { decision: 'allow', generation: 3 });
  assert.equal(h.card('a1')!.receipt, '已批准');
  await assert.rejects(decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 3 }), { code: 'busy' });
});

test('an old generation is stale, and agentd replies map to stale, failed and offline', async () => {
  const h = new Harness();
  h.transport.set('GET', '/approvals', { approvals: [approval(), approval({ id: 'a2' }), approval({ id: 'a3' })] });
  await h.source.refresh();
  const decisions = new StackDecisions(h.source, h.transport.request, async () => true, () => null, () => h.now);
  await assert.rejects(decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 2 }), { code: 'stale' });
  await assert.rejects(decisions.decide('zz', { kind: 'approval', verdict: 'allow', generation: 3 }), { code: 'invalid_args' });
  h.transport.set('POST', '/approvals/a1/decision', { error: 'gone' }, 409);
  await assert.rejects(decisions.decide('a1', { kind: 'approval', verdict: 'deny', generation: 3 }), { code: 'stale' });
  assert.equal((h.card('a1')!.outcome as Json).kind, 'elsewhere');
  h.transport.set('POST', '/approvals/a2/decision', { error: 'boom' }, 500);
  await assert.rejects(decisions.decide('a2', { kind: 'approval', verdict: 'deny', generation: 3 }), { code: 'failed' });
  h.transport.failure = new Error('ECONNREFUSED');
  await assert.rejects(decisions.decide('a3', { kind: 'approval', verdict: 'deny', generation: 3 }), { code: 'offline' });
});

test('a dangerous allow always asks the native confirm, however fresh the click', async () => {
  const h = new Harness();
  h.transport.set('GET', '/approvals', { approvals: [approval({ dangerous: true })] });
  await h.source.refresh();
  h.transport.set('POST', '/approvals/a1/decision', { ok: true });
  const asked: string[] = [];
  let yes = false;
  const click = h.now - 500;
  const decisions = new StackDecisions(h.source, h.transport.request, async (t) => { asked.push(t); return yes; }, () => click, () => h.now);
  const posts = () => h.transport.calls.filter((c) => c.method === 'POST').length;
  await assert.rejects(decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 3 }), { code: 'declined' });
  assert.equal(asked.length, 1);
  await assert.rejects(decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 3, confirmed: true }), { code: 'declined' });
  assert.equal(asked.length, 2);
  assert.equal(posts(), 0);
  yes = true;
  await decisions.decide('a1', { kind: 'approval', verdict: 'allow', generation: 3, confirmed: true });
  assert.equal(asked.length, 3);
  assert.equal(posts(), 1);
});

function panel(phase: ComputerUseActivity['phase'], o: Partial<ComputerUseActivity> = {}): ComputerUseActivity {
  return { phase, targetApp: null, action: '正在读取目标窗口的有限控件摘要', scopeChips: [], ...o };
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
  assert.ok(h.source.collapse('computer-use'));
  h.source.setComputerUse(panel('verifying', { targetApp: '访达' }));
  assert.equal(h.card('computer-use')!.collapsed, true);
  assert.equal(h.card('computer-use')!.phase, 'verifying');
  assert.equal(h.card('computer-use')!.title, '正在检查结果');
  assert.equal(h.card('computer-use')!.at, at);
  h.source.setComputerUse(panel('completed'));
  assert.equal(h.card('computer-use'), undefined);
  assert.equal(h.history[0]!.title, '电脑操作');
  assert.deepEqual(h.ids.at(-1), []);
  h.source.setComputerUse(null);
  assert.equal(h.history.length, 1);
});
