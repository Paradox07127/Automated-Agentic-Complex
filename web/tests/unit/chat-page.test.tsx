import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import type { MockRoute } from '../../src/mock';
import { WIRE_CONVERSATIONS, WIRE_INTERACTIONS, WIRE_RUNS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { C1, T1 } from '../../src/mock/fixtures/ids';
import { WIRE_WORK } from '../../src/mock/fixtures/wire/work';
import { WIRE_WORK_APPROVAL } from './workApproval';
import { chatBridge, mountChat, press, sendLive, takesLines, topics, type } from './chatPage';
import { pluginsReset } from './plugins';
import { settled } from './settled';

it('announces a desktop character only while her model is actually visible', async () => {
  let push: (s: RuntimeSnapshot) => void = () => {};
  chatBridge([], (base) => ({ app: { ...base.app, onRuntime: (cb) => ((push = cb), () => {}) } }));
  await mountChat();
  const snapshot = await window.agenticComplex!.app.runtime();
  const head = () => screen.getByRole('tab', { selected: true }).getAttribute('aria-label');
  act(() => push(snapshot));
  expect(head()).toContain('在桌面');
  act(() => push({ ...snapshot, visibility: { hidden: true } }));
  expect(head()).not.toContain('在桌面');
  act(() => push({ ...snapshot, character: { ...snapshot.character, shown: null } }));
  expect(head()).not.toContain('在桌面');
});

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

it('an approval of this topic is decided in the chat only by the user, also with 派发任务 off', async () => {
  pluginsReset();
  const ask = { ...WIRE_WORK_APPROVAL, title: '忘记记忆', tool_summary: '内容：青色', work: { ...WIRE_WORK_APPROVAL.work!, conversation_id: C1, job_id: null } };
  let pending = [ask, { ...ask, request_id: 'elsewhere', title: '另一个话题', work: { ...ask.work, conversation_id: 'c-other' } }];
  const b = chatBridge([
    { method: 'GET', path: '/approvals', handler: () => ({ status: 200, body: { approvals: pending } }) },
    { method: 'POST', path: '/approvals/:id/decision', handler: () => ((pending = []), { status: 200, body: { ok: true } }) },
  ]);
  const thread = await mountChat();
  const card = await within(thread).findByRole('article', { name: /忘记记忆/ });
  expect(card.textContent).toContain('内容：青色');
  expect(within(thread).queryByRole('article', { name: /另一个话题/ })).toBeNull();
  const path = `/approvals/${ask.request_id}/decision`;
  expect(b.of('POST', path)).toEqual([]);
  await settled();
  fireEvent.click(within(card).getByRole('button', { name: /^批准/ }));
  await waitFor(() => expect(b.of('POST', path)).toEqual([{ generation: ask.generation, decision: 'allow' }]));
  await waitFor(() => expect(within(thread).queryByRole('article', { name: /忘记记忆/ })).toBeNull());
});

it('a question of this topic is answered in the chat, also with 派发任务 off', async () => {
  pluginsReset();
  let pending = [WIRE_INTERACTIONS[0]!, { ...WIRE_INTERACTIONS[0]!, request_id: 'elsewhere', conversation_id: 'c-other' }];
  const b = chatBridge([
    { method: 'GET', path: '/agent/interactions', handler: () => ({ status: 200, body: { requests: pending } }) },
    { method: 'POST', path: '/agent/interactions/:id/answer', handler: () => ((pending = []), { status: 200, body: { ok: true } }) },
  ]);
  const thread = await mountChat();
  const card = await within(thread).findByRole('form', { name: '周报里要不要包含外部会话的提交？' });
  fireEvent.click(within(card).getByRole('option', { name: '不包含' }));
  await waitFor(() => expect(b.of('POST', `/agent/interactions/${WIRE_INTERACTIONS[0]!.request_id}/answer`)).toEqual([{ expected_version: 1, answers: { scope: ['不包含'] } }]));
  await waitFor(() => expect(within(thread).queryByRole('form', { name: /周报/ })).toBeNull());
});

it.each([['codex', false], ['pi', true]] as const)('with 派发任务 off, files are attached for an engine that opens them itself: %s', async (backend, refused) => {
  pluginsReset();
  chatBridge([{ method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: { ...WIRE_RUNTIME, backend, routes: { ...WIRE_RUNTIME.routes, chat: { ...WIRE_RUNTIME.routes.chat, backend } } } }) }]);
  const thread = await mountChat();
  fireEvent.click(within(thread).getByRole('button', { name: '附加' }));
  const add = await screen.findByRole('menuitem', { name: /添加文件或图片/ });
  await waitFor(() => expect(add.getAttribute('aria-disabled') === 'true').toBe(refused));
  expect(add.textContent!.includes('无法附带文件')).toBe(refused);
});

it('says which tool she uses while her reply waits for it', async () => {
  const b = chatBridge([takesLines()]);
  const row = await sendLive(await mountChat(), '查一下天气', 'line-1');
  const item = { run_id: 'run-1', item_id: 'i1', kind: 'tool_call', name: 'webSearch' };
  expect(row.textContent).toContain('正在写回复');
  b.emit('agent_item', { ...item, status: 'started' });
  expect(row.textContent).toContain('工具执行中 │ 网页搜索');
  expect(row.textContent).not.toContain('正在写回复');
  b.emit('agent_item', { ...item, status: 'completed' });
  expect(row.textContent).toContain('正在写回复');
  b.emit('agent_item', { ...item, status: 'started' });
  b.emit('gap', {});  // its end may be among the lost events
  expect(row.textContent).toContain('正在写回复');
});

it.each([[true, 1], [false, 0]])('a side reply offers 派发任务 only while it is on: %s', async (on, times) => {
  if (!on) pluginsReset();
  chatBridge([takesLines(true)]);
  const row = await sendLive(await mountChat(), '进度如何？', 'line-1');
  expect(within(row).queryAllByRole('button', { name: '派发任务' })).toHaveLength(times);
  expect(row.textContent).not.toContain('只读');
});

describe('停止 beside the input', () => {
  const CANCEL = `/conversations/${C1}/cancel`;
  const stop = async () => void fireEvent.click(await screen.findByRole('button', { name: '停止' }));
  const idle: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };
  const confirm = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止任务' }));
  /** The topic's only run is a background one. */
  const bg = (r: { run_id: string | null }) => ({ ...r, ...(r.run_id === 'run-8d03' ? { run_id: 'bg-8d03' } : {}) });
  const background: MockRoute[] = [
    idle,
    { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: WIRE_RUNS.map(bg) } }) },
    { method: 'GET', path: '/work', handler: () => ({ status: 200, body: { work: WIRE_WORK.map(bg), next_cursor: null } }) },
  ];
  const STOP = `/work/${T1}/stop`;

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

  it('goes once agentd tells that the run ended, and the runs are not read by the clock meanwhile', async () => {
    let runs = WIRE_RUNS;
    const b = chatBridge([idle, { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs } }) }]);
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.now() });
    await mountChat();
    await screen.findByRole('button', { name: '停止' });
    const reads = () => b.calls.filter((c) => c.path === '/agent/runs').length;
    const before = reads();
    await act(async () => void vi.advanceTimersByTime(90_000));
    expect(reads()).toBe(before);
    runs = [];
    await b.emit('agent_run', { run_id: 'run-8d03', conversation_id: C1, phase: 'completed', work_kind: 'foreground' });
    await waitFor(() => expect(screen.queryByRole('button', { name: '停止' })).toBeNull());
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

  it('stops background work through the work, after a question that says it can go on', async () => {
    const b = chatBridge(background);
    await mountChat();
    await stop();
    expect(b.of('POST', STOP)).toEqual([]);
    expect(screen.getByRole('dialog').textContent).toContain('后续可在任务详情中「继续」');
    confirm();
    await waitFor(() => expect(b.of('POST', STOP)).toHaveLength(1));
    expect(b.of('POST', CANCEL)).toEqual([]);
  });

  it('asks for the topic’s work while one of its runs goes, and for none while nothing runs', async () => {
    const running = chatBridge([idle]);
    await mountChat();
    await screen.findByRole('button', { name: '停止' });
    const reads = (b: typeof running) => b.calls.filter((c) => c.path.startsWith('/work')).map((c) => c.path);
    expect(reads(running)).toEqual([`/work?conversation_id=${C1}`]);
    cleanup();
    const quiet = chatBridge([idle, { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: [] } }) }]);
    await mountChat();
    await waitFor(() => expect(quiet.calls.some((c) => c.path === '/agent/runs')).toBe(true));
    expect(reads(quiet)).toEqual([]);
  });

  it('stops the topic its dialog was opened in, though another one is shown by then', async () => {
    const b = chatBridge(background);
    await mountChat();
    await stop();
    fireEvent.click(within(topics()).getByText('HostLink 断线排查'));
    await screen.findByText(/超时阈值是 1.5 s/);
    confirm();
    await waitFor(() => expect(b.calls.filter((c) => /\/(cancel|stop)$/.test(c.path)).map((c) => c.path)).toEqual([STOP]));
  });
});
