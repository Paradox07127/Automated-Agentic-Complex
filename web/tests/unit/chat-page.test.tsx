import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS, WIRE_RUNS } from '../../src/mock/fixtures';
import { C1, T1 } from '../../src/mock/fixtures/ids';
import { WIRE_TASK_ROWS } from '../../src/mock/fixtures/wire/work';
import { WIRE_INTERACTION_APPROVAL } from './interactionApproval';
import { chatBridge, mountChat, press, sendLive, takesLines, topics, type } from './chatPage';
import { pluginsReset } from './plugins';
import { settled } from './settled';

it.each([
  ['an empty roster', async () => [], '尚无可用角色', '前往角色页导入', () => expect(window.location.hash).toMatch(/\/character\?.*pane=manage/)],
  ['a roster the shell cannot read', vi.fn(() => Promise.reject(new Error('down'))), /^读取角色列表失败/, '重试', () => waitFor(() => expect(screen.queryByText('尚无可用角色')).toBeNull())],
] as const)('%s ends in a message with a way out, not in loading', async (_name, list, says, way, does) => {
  chatBridge([], (base) => ({
    agentd: { ...base.agentd, request: (async (method, path, body) => (path === '/state' ? { status: 200, body: { character: null } } : base.agentd.request(method, path, body))) as typeof base.agentd.request },
    character: { ...base.character, list: list as typeof base.character.list },
  }));
  await mountChat('', says);
  fireEvent.click(screen.getByRole('button', { name: way }));
  await does();
});

it('a send refused for no model leads to the settings until 重新检测 reads ready', async () => {
  chatBridge([{ method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 503, body: { error: 'no_llm' } }) }]);
  const thread = await mountChat();
  type(thread, '在吗');
  press(thread);
  await within(thread).findByRole('button', { name: /前往配置/ });
  // The page rereads the runtime by itself after a 503; that ready reading must not take the notice away.
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(within(thread).getByRole('button', { name: /前往配置/ })).toBeTruthy();
  fireEvent.click(within(thread).getByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(within(thread).queryByRole('button', { name: /前往配置/ })).toBeNull());
});

it('a role approval is answered in the chat only by the user, also with 派发任务 off', async () => {
  pluginsReset();
  const now = NOW / 1000;
  const ask = { ...WIRE_INTERACTION_APPROVAL, conversation_id: C1, created_at: now - 5, expires_at: now + 120,
    data: { ...WIRE_INTERACTION_APPROVAL.data, questions: [{ id: 'decision', question: '忘记记忆', options: [{ label: '允许' }, { label: '拒绝' }] }], preview: { source: 'agentd', title: null, kind: 'other', raw_input: { 内容: '青色' } }, job_id: null } };
  let pending = [ask];
  const b = chatBridge([
    { method: 'GET', path: '/agent/interactions', handler: () => ({ status: 200, body: { requests: pending } }) },
    { method: 'POST', path: '/agent/interactions/:id/answer', handler: () => ((pending = []), { status: 200, body: {} }) },
  ]);
  const thread = await mountChat();
  const card = await within(thread).findByRole('article', { name: /忘记记忆/ });
  expect(card.textContent).toContain('内容：青色');
  const path = `/agent/interactions/${ask.request_id}/answer`;
  expect(b.of('POST', path)).toEqual([]);
  await settled();
  fireEvent.click(within(card).getByRole('button', { name: /^批准/ }));
  await waitFor(() => expect(b.of('POST', path)).toEqual([{ expected_version: ask.revision, answers: { decision: ['allow'] } }]));
  await waitFor(() => expect(within(thread).queryByRole('article', { name: /忘记记忆/ })).toBeNull());
});

describe('停止 beside the input', () => {
  const CANCEL = `/conversations/${C1}/cancel`;
  const stop = async () => void fireEvent.click(await screen.findByRole('button', { name: '停止' }));
  const idle: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };
  const confirm = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止任务' }));
  /** The topic's only run is a background one, of a task with or without a job. */
  const background = (job: boolean): MockRoute[] => {
    const bg = (r: { run_id: string | null }) => ({ ...r, ...(r.run_id === 'run-8d03' ? { run_id: 'bg-8d03' } : {}), ...(job ? {} : { job_id: null }) });
    return [
      idle,
      { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: WIRE_RUNS.map(bg) } }) },
      { method: 'GET', path: '/agent/tasks', handler: () => ({ status: 200, body: { tasks: WIRE_TASK_ROWS.map(bg), next_cursor: null } }) },
    ];
  };

  it('stops her voice', async () => {
    const stopSpeech = vi.fn(async () => {});
    let push: (s: RuntimeSnapshot) => void = () => {};
    chatBridge([], (base) => ({ avatar: { ...base.avatar, stopSpeech }, app: { ...base.app, onRuntime: (cb) => ((push = cb), () => {}) } }));
    await mountChat();
    const s = await window.agenticComplex!.app.runtime();
    act(() => push({ ...s, avatar: { ...s.avatar, speaking: true } }));
    await stop();
    expect(stopSpeech).toHaveBeenCalledTimes(1);
  });

  it('stops the reply being written at once', async () => {
    const b = chatBridge([idle]);
    await mountChat();
    await stop();
    await waitFor(() => expect(b.of('POST', CANCEL)).toEqual([{ run_id: 'run-8d03', generation: 1 }]));
  });

  it('stops a line just sent, with 派发任务 off', async () => {
    pluginsReset();
    const b = chatBridge([idle, takesLines()]);
    await sendLive(await mountChat(), '在吗', 'line-1');
    await stop();
    await waitFor(() => expect(b.of('POST', CANCEL)).toEqual([{ run_id: 'run-1', generation: 1 }]));
  });

  it('stops a background job through the job, after a question', async () => {
    const b = chatBridge(background(true));
    await mountChat();
    await stop();
    const path = `/agent/jobs/${WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T1)!.job_id}/cancel`;
    expect(b.of('POST', path)).toEqual([]);
    confirm();
    await waitFor(() => expect(b.of('POST', path)).toHaveLength(1));
    expect(b.of('POST', CANCEL)).toEqual([]);
  });

  it('asks only for the task whose run goes, and for none while nothing runs', async () => {
    const running = chatBridge([idle]);
    await mountChat();
    await screen.findByRole('button', { name: '停止' });
    const reads = (b: typeof running) => b.calls.filter((c) => c.path.startsWith('/agent/tasks')).map((c) => c.path);
    expect(reads(running)).toEqual(['/agent/tasks?run_id=run-8d03']);
    cleanup();
    const quiet = chatBridge([idle, { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: [] } }) }]);
    await mountChat();
    await waitFor(() => expect(quiet.calls.some((c) => c.path === '/agent/runs')).toBe(true));
    expect(reads(quiet)).toEqual([]);
  });

  it('stops the topic its dialog was opened in, though another one is shown by then', async () => {
    const b = chatBridge(background(false));
    await mountChat();
    await stop();
    fireEvent.click(within(topics()).getByText('HostLink 断线排查'));
    await screen.findByText(/超时阈值是 1.5 s/);
    confirm();
    await waitFor(() => expect(b.calls.filter((c) => c.path.endsWith('/cancel')).map((c) => c.path)).toEqual([CANCEL]));
  });
});
