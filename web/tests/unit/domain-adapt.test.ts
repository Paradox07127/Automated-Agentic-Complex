import { describe, expect, it } from 'vitest';
import { fromRuntimePublic, turnsToMessages } from '../../src/domain/adapt';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { turnState } from '../../src/pages/chat/stream';
import { C1_TURNS } from '../../src/mock/fixtures/chatDemo';

it.each([
  ['whose words went with a deleted memory', { state: 'cancelled', user_text: '', reply: '' }, '用到的记忆已删除，这轮对话的文字也一并移除'],
  ['stopped before a word', { state: 'cancelled', user_text: '你好', reply: '' }, '已取消'],
  ['cancelled with its words kept', { state: 'cancelled', user_text: '你好', reply: '早上好。' }, undefined],
  ['cut off', { state: 'interrupted', user_text: '你好', reply: '早上好。' }, '已中断'],
  ['that failed', { state: 'failed', user_text: '你好', reply: '' }, '失败'],
])('a reply %s says what became of it', (_, turn, word) => {
  const reply = turnsToMessages([{ ...C1_TURNS[0]!, source: 'text', ...turn }]).find((m) => m.kind === 'ai')!;
  expect(turnState(reply.state ?? 'completed')).toBe(word);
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
