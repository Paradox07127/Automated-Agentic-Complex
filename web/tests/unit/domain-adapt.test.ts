import { describe, expect, it } from 'vitest';
import { fromCodingReview, fromLedgerTask, fromRuntimePublic, fromSession, fromTaskRow, isCodingReview, mergeTasks, turnsToMessages } from '../../src/domain/adapt';
import { WIRE_LEDGER, WIRE_RUNTIME, WIRE_SESSIONS, WIRE_TASK_ROWS } from '../../src/mock/fixtures';
import { S_5E10, T1, T2, T7 } from '../../src/mock/fixtures/ids';
import { turnState } from '../../src/pages/chat/stream';
import { WIRE_TURNS } from './chatTurns';

it.each([
  ['whose words went with a deleted memory', { state: 'cancelled', user_text: '', reply: '' }, '用到的记忆已删除，这轮对话的文字也一并移除'],
  ['stopped before a word', { state: 'cancelled', user_text: '你好', reply: '' }, '已取消'],
  ['cancelled with its words kept', { state: 'cancelled', user_text: '你好', reply: '早上好。' }, undefined],
  ['cut off', { state: 'interrupted', user_text: '你好', reply: '早上好。' }, '已中断'],
  ['that failed', { state: 'failed', user_text: '你好', reply: '' }, '失败'],
])('a reply %s says what became of it', (_, turn, word) => {
  const reply = turnsToMessages([{ ...WIRE_TURNS[0]!, source: 'text', ...turn }]).find((m) => m.kind === 'ai')!;
  expect(turnState(reply.state ?? 'completed')).toBe(word);
});

describe('tasks', () => {
  const ledger = WIRE_LEDGER.find((l) => `task:${l.task_id}` === T7)!;

  it('a coding review is settled against the delivery its result names', () => {
    const delivery_id = 'delivery-0123456789abcdef0123456789abcdef';
    const t = fromLedgerTask({ ...ledger, state: 'needs_review', result: { exit_code: null, output_tail: null, reason: 'no_verify_cmd', delivery_id } });
    expect(isCodingReview(t) && fromCodingReview(t)).toMatchObject({ delivery_id, task_id: T7 });
  });

  it('a task that agentd lists in two places is one row', () => {
    const all = mergeTasks(WIRE_TASK_ROWS.map((r) => fromTaskRow(r)), WIRE_LEDGER.map(fromLedgerTask), WIRE_SESSIONS.map(fromSession));
    expect(all.filter((t) => t.id === T2)).toHaveLength(1);
    expect(all.filter((t) => t.id === `ext:${S_5E10}`)).toHaveLength(1);
    const run = { ...ledger, task_id: 'character-run-8d03', target: 'character' };
    const job = { ...WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T1)!, task_id: run.task_id };
    expect(mergeTasks([fromTaskRow(job, run)], [fromLedgerTask(run)], []).map((t) => t.id)).toEqual([T1]);
  });
});

describe('the AI engine', () => {
  const codex = (over: object) => fromRuntimePublic({ ...WIRE_RUNTIME, backend: 'codex', selected_runtime: null, ...over }).runtimes.find((x) => x.id === 'codex');

  it('signed in to the app\'s own account, reads that account and not the terminal\'s', () => {
    const login = (accounts: object) => codex({ auth_source: 'product_login', product_login: { ...WIRE_RUNTIME.product_login, accounts } })?.authenticated;
    expect(login({ codex: { signed_in: true, email: null, plan: null } })).toBe(true);
    expect(login({ codex: { signed_in: false, email: null, plan: null } })).toBe(false);
    expect(login({})).toBe(false);
  });

  it('a chosen program that is gone is not replaced by another install', () => {
    expect(codex({ runtime_source: 'local', executable: '/gone/codex', error: 'local_runtime_missing' })).toMatchObject({ path: null, version: null, authenticated: false });
  });
});
