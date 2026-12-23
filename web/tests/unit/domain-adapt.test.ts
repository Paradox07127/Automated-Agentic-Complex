import { describe, expect, it } from 'vitest';
import { fromCodingReview, fromInteraction, fromLedgerTask, fromRun, fromRuntimePublic, fromSession, fromTaskRow, fromToolItem, indexActiveRuns, isCodingReview, mergeTasks, runFailure, turnsToMessages } from '../../src/domain/adapt';
import { turnState } from '../../src/pages/chat/stream';
import type { WireRunItem, WireSession, WireTaskRow } from '../../src/domain/wire';
import i18n from '../../src/i18n';
import { at, NOW, WIRE_INTERACTION_APPROVAL, WIRE_INTERACTIONS, WIRE_ITEMS, WIRE_LEDGER, WIRE_RUNTIME, WIRE_SESSIONS, WIRE_TASK_ROWS, WIRE_TASK_RUNS } from '../../src/mock/fixtures';
import { C1, Q1, S_5E10, S_C07A, T1, T2, T3, T5, T7 } from '../../src/mock/fixtures/ids';
import { WIRE_TURNS } from './chatTurns';

const one = <T>(list: readonly T[], pred: (x: T) => boolean): T => {
  const x = list.find(pred);
  if (!x) throw new Error('fixture missing');
  return x;
};
const row = (id: string): WireTaskRow => one(WIRE_TASK_ROWS, (r) => r.canonical_task_id === id);
const ledgerOf = (r: WireTaskRow) => WIRE_LEDGER.find((l) => l.task_id === r.task_id);
const runOf = (r: WireTaskRow) => WIRE_TASK_RUNS.find((x) => x.run_id === r.run_id);
const tasks = () => mergeTasks(WIRE_TASK_ROWS.map((r) => fromTaskRow(r, ledgerOf(r), runOf(r))), WIRE_LEDGER.map(fromLedgerTask), WIRE_SESSIONS.map(fromSession));

it('turnsToMessages: a turn whose words went with a deleted memory says so; one stopped before a word stays cancelled', () => {
  const cancelled = { ...WIRE_TURNS[0]!, source: 'text', state: 'cancelled', reply: '', raw_reply: null };
  const label = (turn: typeof cancelled) => {
    const reply = turnsToMessages([turn]).find((m) => m.kind === 'ai')!;
    return turnState(reply.state!);
  };
  expect(label({ ...cancelled, user_text: '' })).toBe('用到的记忆已删除，这轮对话的文字也一并移除');
  expect(label({ ...cancelled, user_text: '你好' })).toBe('已取消');
  // A line of her own never had words of his.
  expect(label({ ...cancelled, source: 'proactive', user_text: '' })).toBe('已取消');
});

it('turnsToMessages: a cancelled reply whose words are still there carries no state word; an interrupted one keeps its own', () => {
  const turn = { ...WIRE_TURNS[0]!, source: 'text', user_text: '你好', reply: '早上好，今天也一起加油。' };
  const word = (state: string) => turnState(turnsToMessages([{ ...turn, state }]).find((m) => m.kind === 'ai')!.state!);
  expect(word('cancelled')).toBeUndefined();
  expect(word('interrupted')).toBe('已中断');
  expect(word('failed')).toBe('失败');
});

it('turnsToMessages: a stored reply keeps its buttons, and one without them has no such field', () => {
  const guide_actions = [{ kind: 'start_tour' as const, label: '跟着配置', tour_id: 'teach-model' }];
  const replies = turnsToMessages([{ ...WIRE_TURNS[0]!, guide_actions }, WIRE_TURNS[1]!]).filter((m) => m.kind === 'ai');
  expect(replies[0]).toMatchObject({ guide_actions });
  expect(replies[1]).not.toHaveProperty('guide_actions');
});

describe('tasks and pending', () => {
  it('fromInteraction: questions keep their options, no deadline is null, job maps to its task', () => {
    const q = fromInteraction(one(WIRE_INTERACTIONS, (x) => x.request_id === Q1), NOW);
    expect(q).toMatchObject({ id: Q1, task_id: T1, conversation_id: C1, revision: 1, expires_at: null, seconds_left: null, resolved: false });
    expect(q.questions[0]?.options.map((o) => o.label)).toEqual(['包含', '不包含', '单列一节']);
    expect(q.since).toBe(at(14, 27, 40));
    const ap = fromInteraction(WIRE_INTERACTION_APPROVAL, NOW);
    expect(ap.interaction_kind).toBe('approval');
    expect(ap.preview_text).toContain('10 月.xlsx');
    expect(ap.expires_at).toBe(at(14, 34));
    expect(ap.seconds_left).toBeCloseTo((at(14, 34) - NOW) / 1000);
  });

  it('fromCodingReview: the review carries the delivery id the ledger result keeps', () => {
    const wire = { ...one(WIRE_LEDGER, (l) => `task:${l.task_id}` === T7), state: 'needs_review', result: { exit_code: null, output_tail: null, reason: 'no_verify_cmd', delivery_id: 'delivery-0123456789abcdef0123456789abcdef' } };
    const t = fromLedgerTask(wire);
    expect(isCodingReview(t)).toBe(true);
    expect(fromCodingReview(t as Parameters<typeof fromCodingReview>[0])).toMatchObject({ id: `c-${wire.task_id}`, delivery_id: 'delivery-0123456789abcdef0123456789abcdef', task_id: T7 });
    expect(fromTaskRow({ ...row(T2), state: 'needs_review' }, { ...ledgerOf(row(T2))!, state: 'needs_review', result: wire.result }).delivery_id).toBe(wire.result.delivery_id);
  });

  it('fromLedgerTask and mergeTasks: a ledger row seen in /agent/tasks appears once; external sessions add ext rows', () => {
    expect(fromLedgerTask(one(WIRE_LEDGER, (l) => `task:${l.task_id}` === T7))).toMatchObject({ id: T7, source: 'code', agent: 'Claude Code', status: 'interrupted' });
    const all = tasks();
    expect(all.filter((t) => t.id === T2)).toHaveLength(1);
    expect(all.find((t) => t.id === T5)).toMatchObject({ source: 'ext', agent: 'Claude Code', title: 'demo-app' });
  });

  it('fromTaskRow and fromLedgerTask: a title blanked when its words were taken back reads as a withdrawn task', () => {
    expect(fromTaskRow({ ...row(T1), title: '' }).title).toBe('已撤回的任务');
    expect(fromLedgerTask({ ...one(WIRE_LEDGER, (l) => `task:${l.task_id}` === T7), title: '' }).title).toBe('已撤回的任务');
  });

  it('mergeTasks: a job row whose task_id is a ledger row (its run) hides that ledger row', () => {
    const job = { ...row(T1), task_id: 'character-run-8d03' };
    const ledger = { ...one(WIRE_LEDGER, (l) => `task:${l.task_id}` === T7), task_id: 'character-run-8d03', target: 'character' };
    const merged = mergeTasks([fromTaskRow(job, ledger)], [fromLedgerTask(ledger)], []);
    expect(merged.map((t) => t.id)).toEqual([T1]);
  });

  it('fromSession: own sessions point at their ledger row, external ones at their ext row', () => {
    const own = fromSession(one(WIRE_SESSIONS, (s) => s.session_id === S_C07A));
    expect(own).toMatchObject({ id: S_C07A, own: true, kind: 'code', task_id: T2, agent: 'Codex', state: 'awaiting_approval', since: at(14, 31, 38) });
    const ext = fromSession(one(WIRE_SESSIONS, (s) => s.session_id === S_5E10));
    expect(ext).toMatchObject({ kind: 'ext', task_id: T5, display_session: S_5E10, title: 'demo-app' });
    expect(fromSession({ ...one(WIRE_SESSIONS, (s) => s.session_id === S_5E10), state: 'subagent' }).state).toBe('running');
  });

  it("mergeTasks: an own session's row starts when the session started, not at its last progress", () => {
    const wire = { ...one(WIRE_SESSIONS, (s) => s.session_id === S_C07A), task_id: null, started_at: 1000, updated_at: 2000 } as WireSession;
    const [t] = mergeTasks([], [], [fromSession(wire)]);
    expect(t).toMatchObject({ id: S_C07A, created_at: 1_000_000, started_at: 1_000_000, updated_at: 2_000_000 });
  });

  it('runFailure: a failure with no sentence of its own reads in the display language, neither agentd’s Chinese text nor its code', async () => {
    const run = { ...WIRE_TASK_RUNS[0]!, state: 'failed', result: { error: 'agent_run_failed', failure: { code: 'unknown', retryable: false, public_message: '本次请求失败，请稍后再试。' } } };
    await i18n.changeLanguage('en');
    try {
      const reason = runFailure(run)!.reason;
      expect(reason).toMatch(/didn’t finish/);
      expect(reason).not.toContain('本次请求失败');
      expect(reason).not.toContain('agent_run_failed');
    } finally {
      await i18n.changeLanguage('zh-Hans');
    }
  });

  it('fromRun and indexActiveRuns: live runs keyed by the task whose row names them', () => {
    expect(fromRun(one(WIRE_TASK_RUNS, (r) => r.run_id === 'run-5b20'))).toMatchObject({ task_id: 'character-run-5b20', started_at: at(10, 40), ended_at: at(10, 58), state: 'completed' });
    const live = indexActiveRuns(WIRE_TASK_RUNS, tasks());
    expect(Object.keys(live).sort()).toEqual([T1, T3].sort());
    expect(live[T1]).toMatchObject({ run_id: 'run-8d03', generation: 1, phase: null, since: at(14, 22, 5), plan: null, conversation_id: C1 });
    const waiting = { ...runOf(row(T1))!, state: 'waiting_user', ended_at: at(14, 28) / 1000, state_since: at(14, 28) / 1000 };
    expect(indexActiveRuns([waiting], tasks())[T1]?.since).toBe(at(14, 28));
  });
});

describe('steps and conversation', () => {
  it('fromToolItem: tool calls only; an open call has no end; only a terminal status ends it', () => {
    const items = WIRE_ITEMS['run-8d03'] ?? [];
    const open = items.find((i) => i.status === 'in_progress');
    if (!open) throw new Error('fixture missing');
    expect(fromToolItem(open)).toMatchObject({ kind: 'tool_call', name: 'Bash · python 统计', status: 'in_progress', created_at: at(14, 31, 30), updated_at: null });
    expect(fromToolItem({ ...open, kind: 'assistant_text' } as WireRunItem)).toBeNull();
    expect(fromToolItem({ ...open, status: 'denied' })?.status).toBe('in_progress');
    expect(fromToolItem({ ...open, status: 'failed' })?.status).toBe('failed');
  });
});

describe('character, diagnostics, kernel', () => {
  it('fromRuntimePublic: under product_login the kernel sign-in is the app profile, not the terminal CLI', () => {
    const installed = WIRE_RUNTIME.installed_runtimes.map((x) => (x.backend === 'codex' ? { ...x, authenticated: false } : x));
    const base = { ...WIRE_RUNTIME, backend: 'codex' as const, auth_source: 'product_login' as const, selected_runtime: null, installed_runtimes: installed };
    const codex = (w: typeof base) => fromRuntimePublic(w).runtimes.find((x) => x.id === 'codex');
    const signedIn = { ...base, product_login: { ...base.product_login, accounts: { codex: { signed_in: true, email: null, plan: null } } } };
    expect(codex(signedIn)?.authenticated).toBe(true);
    const signedOut = { ...signedIn, installed_runtimes: WIRE_RUNTIME.installed_runtimes, product_login: { ...base.product_login, accounts: { codex: { signed_in: false, email: null, plan: null } } } };
    expect(codex(signedOut)?.authenticated).toBe(false);
    // Not probed yet (agentd reports product_login_checking): not signed in, never 不需要.
    expect(codex({ ...base, product_login: { ...base.product_login, accounts: {} } })?.authenticated).toBe(false);
  });

  it('fromRuntimePublic: a configured kernel program that is gone is not stood in for by another install', () => {
    const w = { ...WIRE_RUNTIME, backend: 'codex' as const, runtime_source: 'local' as const, executable: '/gone/codex', selected_runtime: null, error: 'local_runtime_missing' };
    expect(w.installed_runtimes.some((r) => r.backend === 'codex')).toBe(true);
    expect(fromRuntimePublic(w).runtimes.find((x) => x.id === 'codex')).toMatchObject({ path: null, version: null, authenticated: false });
  });

  it('fromRuntimePublic: a configured kernel program whose probe is still pending keeps its installed row', () => {
    const w = { ...WIRE_RUNTIME, backend: 'codex' as const, runtime_source: 'local' as const, executable: '/opt/homebrew/bin/codex', selected_runtime: null, error: 'runtime_probe_pending' };
    expect(fromRuntimePublic(w).runtimes.find((x) => x.id === 'codex')).toMatchObject({ path: '/opt/homebrew/bin/codex', version: '0.51.0', entry_supported: true });
  });

  it('fromRuntimePublic: names the ACP engine in the interface language, other engines by their backend title', async () => {
    const w = { ...WIRE_RUNTIME, available_backends: [...WIRE_RUNTIME.available_backends, { id: 'acp' as const, title: 'ACP', available: true, reason: null }] };
    const name = (id: string) => fromRuntimePublic(w).runtimes.find((x) => x.id === id)?.name;
    expect(name('acp')).toBe('ACP 智能体');
    await i18n.changeLanguage('en');
    try {
      expect(name('acp')).toBe('ACP Agent');
      expect(name('pi')).toBe(WIRE_RUNTIME.available_backends.find((b) => b.id === 'pi')!.title);
    } finally {
      await i18n.changeLanguage('zh-Hans');
    }
  });
});
