import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireTurn } from '../../src/domain';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS, WIRE_TURNS } from '../../src/mock/fixtures';
import { C1, C2, Q1 } from '../../src/mock/fixtures/ids';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
import { reasonOf } from '../../src/pages/chat/reasons';
import { ChatPage } from '../../src/pages/chat/Page';
import { chatStream } from '../../src/pages/chat/stream';
import { ToastHost } from '../../src/shell/toast';
import { AgentdCallError } from '../../src/bridge/agentd';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => {
  pluginsOn();
  // Publish the mock character, conversation, and turn reads without waiting for three timer ticks.
  notifyManager.setScheduler(queueMicrotask);
});
afterEach(() => pluginsReset());

afterEach(() => {
  notifyManager.setScheduler(defaultScheduler);
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A native-like bridge over the mock routes plus `routes`, recording every agentd request; `emit` plays a feed event. */
function bridge(routes: MockRoute[] = [], capabilities: Partial<AgenticComplexBridge['capabilities']> = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({ surface: 'main', still: true, routes, capabilities });
  const calls: Call[] = [];
  let onEvent: ((e: StreamEvent) => void) | null = null;
  let onReload: (() => void) | null = null;
  window.agenticComplex = {
    ...base,
    agentd: {
      ...base.agentd,
      request: (method, path, body) => {
        calls.push({ method, path, body });
        return base.agentd.request(method, path, body);
      },
    },
    feed: {
      subscribe: (e, r) => {
        onEvent = e;
        onReload = r;
        return () => {};
      },
    },
  };
  const emit = (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) }));
  const of = (method: string, prefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(prefix));
  return { calls, emit, of, reload: () => act(() => onReload?.()) };
}

const idleList: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };

async function mount(search = '') {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('region', { name: '消息' });
}

const topics = () => screen.getByRole('navigation', { name: '话题' });
const rowOf = (title: string) => within(topics()).getByText(title).closest<HTMLElement>('[data-topic]')!;
/** Right-clicks the topic row and takes `name` from its menu. */
const menu = (title: string, name: RegExp | string) => {
  fireEvent.contextMenu(rowOf(title), { clientX: 40, clientY: 60 });
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
};

describe('chat reads', () => {
  it('reads conversations, turns and the three task reads; never lanes or messages', async () => {
    const b = bridge();
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    await waitFor(() => expect(b.of('GET', '/agent/runs').length).toBeGreaterThan(0));
    const gets = b.calls.filter((c) => c.method === 'GET').map((c) => c.path);
    expect(gets).toContain('/conversations?character=si');
    expect(gets).toContain(`/conversations/${C1}/turns`);
    expect(gets).toContain(`/agent/tasks?conversation_id=${C1}&limit=100`);
    expect(gets).toContain('/agent/interactions');
    expect(gets).toContain('/agent/runs');
    expect(gets).toContain('/character/runtime');
    expect(gets.some((p) => /lanes|messages|runs\/live/.test(p))).toBe(false);
    for (const c of b.calls.filter((x) => x.method === 'GET')) expect(c.body).toBeUndefined();
  });

  it('shows her topics, pinned first, each row with its last line and time, and archived rows', async () => {
    bridge();
    await mount();
    const nav = topics();
    expect(await within(nav).findByText('周报整理')).toBeTruthy();
    // Her active topic is the default one: it says where her desktop lines go, where the others have their last line and time.
    expect(rowOf('周报整理').textContent).toBe('周报整理桌面上和角色说的话都接在这里默认');
    expect(rowOf('HostLink 断线排查').textContent).toMatch(/^HostLink 断线排查日志里 11:38 心跳连续 3 次超时，之后重连成功。.*11:40$/);
    expect(within(nav).getByRole('button', { name: '已归档 3' })).toBeTruthy();
    const thread = screen.getByRole('region', { name: '消息' });
    expect(await within(thread).findByText(/改好了：Companion 58 条/)).toBeTruthy();
    // The line for the pending question (14:27) sits in the stream at its creation time, before the 14:29 turn.
    const kinds = [...thread.querySelectorAll<HTMLElement>('[data-kind]:not([data-stub])')].map((n) => n.dataset.kind).filter((k) => k !== 'undefined');
    expect(kinds.slice(-3)).toEqual(['asks', 'me', 'ai']);
  });

  it('shows a turn end state, a spoken source and another character by name', async () => {
    const turns: WireTurn[] = [
      { ...WIRE_TURNS[0]!, state: 'cancelled', source: 'voice' },
      { ...WIRE_TURNS[1]!, character_id: 'voice_a' },
    ];
    bridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns, before: null } }) }]);
    const thread = await mount();
    expect(await within(thread).findByText('■ 已取消')).toBeTruthy();
    expect(within(thread).getAllByText(/│ 语音/).length).toBe(1);
    const reply = within(thread).getByText(/改好了：Companion/).closest<HTMLElement>('[data-kind="ai"]')!;
    expect(within(reply).getByText('佩丽卡')).toBeTruthy();
  });

  it('loads older turns with ?before= and hides the button when agentd says there are none', async () => {
    const older: WireTurn = { ...WIRE_TURNS[0]!, id: 120, turn_id: 'tr1', user_text: '上周的周报也在吗？', reply: '在，放在 2026-W43。' };
    const b = bridge([
      {
        method: 'GET',
        path: '/conversations/:id/turns',
        handler: ({ query }) => ({ status: 200, body: query.get('before') === '301' ? { turns: [older], before: null } : { turns: WIRE_TURNS, before: 301 } }),
      },
    ]);
    const thread = await mount();
    fireEvent.click(await within(thread).findByRole('button', { name: '加载更早的消息' }));
    expect(await within(thread).findByText('上周的周报也在吗？')).toBeTruthy();
    expect(b.of('GET', `/conversations/${C1}/turns?before=301`)).toHaveLength(1);
    await waitFor(() => expect(within(thread).queryByRole('button', { name: '加载更早的消息' })).toBeNull());
  });

  it('refreshes tasks after background lifecycle updates and turns after unowned final notices', async () => {
    const b = bridge();
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    const tasks = () => b.of('GET', '/agent/tasks?conversation_id=').length;
    const turns = () => b.of('GET', `/conversations/${C1}/turns`).length;
    const tasksBefore = tasks();
    const turnsBefore = turns();
    b.emit('background_job', { job_id: 'bg-qa', state: 'needs_review' });
    b.emit('line', { line_id: 'job-report-qa', final: true, text_delta: '' });
    await waitFor(() => expect(tasks()).toBeGreaterThan(tasksBefore));
    await waitFor(() => expect(turns()).toBeGreaterThan(turnsBefore));
  });
});

const send = async (thread: HTMLElement, text: string) => {
  fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: text } });
  fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
};

const pick = (title: string) => fireEvent.click(within(topics()).getByText(title));

describe('chat review fixes', () => {
  it('a live reply stays in the conversation it was sent from', async () => {
    bridge();
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    await send(thread, '统计表好了吗？');
    await waitFor(() => expect(thread.querySelector('[data-live]')).toBeTruthy());
    pick('HostLink 断线排查');
    await within(thread).findByText(/超时阈值是 1.5 s/);
    expect(thread.querySelector('[data-live]')).toBeNull();
    expect(within(thread).queryByText('统计表好了吗？')).toBeNull();
    pick('周报整理');
    await waitFor(() => expect(thread.querySelector('[data-live]')).toBeTruthy());
  });

  it('says why agentd refused an approval answer', () => {
    expect(reasonOf(new AgentdCallError(400, 'invalid_approval', undefined, { error: 'invalid_approval' }, 'x'))).toBe('审批仅支持允许或拒绝');
    expect(reasonOf(new AgentdCallError(400, 'approval_expired', undefined, { error: 'approval_expired' }, 'x'))).toBe('审批已过期');
  });

  it('a line sent while a foreground run works is a side answer even with no task row', async () => {
    bridge([{ method: 'GET', path: '/agent/tasks', handler: () => ({ status: 200, body: { tasks: [], next_cursor: null } }) }]);
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    await send(thread, '统计表好了吗？');
    const side = await waitFor(() => {
      const n = thread.querySelector<HTMLElement>('[data-live] [data-kind="side"]');
      expect(n).toBeTruthy();
      return n!;
    });
    expect(within(side).getByText('只读')).toBeTruthy();
  });

  it('the gap note goes once the reply has landed in the turns', async () => {
    let landed = false;
    const reply: WireTurn = { ...WIRE_TURNS[WIRE_TURNS.length - 1]!, id: 999, turn_id: '7a1e5c0b9d24', user_text: '统计表好了吗？', reply: '统计表已生成。' };
    const b = bridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: landed ? [...WIRE_TURNS, reply] : WIRE_TURNS, before: null } }) }]);
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    await send(thread, '统计表好了吗？');
    await waitFor(() => expect(thread.querySelector('[data-live]')).toBeTruthy());
    b.reload();
    expect(await within(thread).findByText(/实时输出曾中断/)).toBeTruthy();
    landed = true;
    b.reload();
    expect(await within(thread).findByText('统计表已生成。')).toBeTruthy();
    await waitFor(() => expect(within(thread).queryByText(/实时输出曾中断/)).toBeNull());
  });

  it('a failed line and its 重发 do not follow to another conversation, and wait in their own', async () => {
    bridge();
    const thread = await mount('&demo=sendfail');
    expect(await within(thread).findByText(/发送失败/)).toBeTruthy();
    pick('HostLink 断线排查');
    await within(thread).findByText(/超时阈值是 1.5 s/);
    expect(within(thread).queryByText(/发送失败/)).toBeNull();
    pick('周报整理');
    await within(thread).findByText('按项目分组，不要按日期。');
    expect(within(thread).getByText(/发送失败/)).toBeTruthy();
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });
});

describe('chat writes', () => {
  it('sends {text} to the conversation, shows the side answer live and re-reads the turns at the final line', async () => {
    const b = bridge();
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '统计表好了吗？' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toHaveLength(1));
    expect(b.of('POST', `/conversations/${C1}/messages`)[0]!.body).toEqual({ text: '统计表好了吗？' });
    const side = await waitFor(() => {
      const n = thread.querySelector<HTMLElement>('[data-live] [data-kind="side"]');
      expect(n).toBeTruthy();
      return n!;
    });
    expect(within(side).getByText('只读')).toBeTruthy();
    const before = b.of('GET', `/conversations/${C1}/turns`).length;
    b.emit('line', { line_id: '7a1e5c0b9d24', text_delta: '还在算，', final: false, conversation_id: C1, run_id: '7a1e5c0b9d24' });
    b.emit('line', { line_id: '7a1e5c0b9d24', text_delta: '大约两分钟。', final: true, conversation_id: C1, run_id: '7a1e5c0b9d24', error: null, cancelled: false });
    expect(await within(side).findByText('还在算，大约两分钟。')).toBeTruthy();
    await waitFor(() => expect(b.of('GET', `/conversations/${C1}/turns`).length).toBe(before + 1));
  });

  /** `POST /conversations/{id}/messages` answering a deterministic command with 200 `body` (no line_id). */
  const command = (status: number, body: unknown): MockRoute => ({ method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status, body }) });
  const sendLine = async (text: string, routes: MockRoute[]) => {
    bridge(routes);
    const thread = await mount();
    await within(thread).findByText('按项目分组，不要按日期。');
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: text } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    return thread;
  };

  it('a 提醒我 command shows the line and a local confirmation, with no pending reply', async () => {
    const due = NOW / 1000 + 600;
    const commitment = { id: 'c9', text: '喝水', due_at: due, state: 'armed', created_at: NOW / 1000, created_line: null, delivered_line: null, updated_at: NOW / 1000 };
    const thread = await sendLine('提醒我十分钟后喝水', [command(200, { command: 'remind', commitment })]);
    const pad = (n: number) => String(n).padStart(2, '0');
    const at = new Date(due * 1000);
    expect(await within(thread).findByText(`已设置提醒：${pad(at.getHours())}:${pad(at.getMinutes())} 提醒「喝水」`)).toBeTruthy();
    const live = thread.querySelector<HTMLElement>('[data-live]')!;
    expect(within(live).getByText('提醒我十分钟后喝水')).toBeTruthy();
    expect(thread.querySelector('[data-live] [aria-live]')).toBeNull();
  });

  it('a 提醒我 command due on another day names the day before the clock time', async () => {
    const due = NOW / 1000 + 26 * 3600;
    const commitment = { id: 'c11', text: '交报告', due_at: due, state: 'armed', created_at: NOW / 1000, created_line: null, delivered_line: null, updated_at: NOW / 1000 };
    const thread = await sendLine('提醒我明天下午交报告', [command(200, { command: 'remind', commitment })]);
    const pad = (n: number) => String(n).padStart(2, '0');
    const at = new Date(due * 1000);
    expect(await within(thread).findByText(`已设置提醒：${at.getMonth() + 1}月${at.getDate()}日 ${pad(at.getHours())}:${pad(at.getMinutes())} 提醒「交报告」`)).toBeTruthy();
  });

  it('a 提醒我 command waiting for a session says what it waits for instead of a clock time', async () => {
    const commitment = { id: 'c10', text: '看结果', due_at: null, trigger: { kind: 'session_done', agent: 'claude' }, state: 'armed', created_at: NOW / 1000, created_line: null, delivered_line: null, updated_at: NOW / 1000 };
    const thread = await sendLine('Claude 做完提醒我看结果', [command(200, { command: 'remind', commitment })]);
    expect(await within(thread).findByText('已设置提醒：将在 claude 完成后提醒「看结果」')).toBeTruthy();
  });

  it.each([
    [{ command: 'remember', fact_id: 'f1' }, '已记入记忆'],
    [{ command: 'remember', fact_id: 'f1', reinforced: true }, '该条目已存在于记忆中'],
    [{ command: 'remember', fact_id: null, skipped: 'paused' }, '记忆已暂停，未记录'],
    [{ command: 'remember', fact_id: null, skipped: 'no_memory' }, '已开启「此轮不记录」，未记录'],
    [{ command: 'mute' }, '已处理'],
  ])('a command answered with %j shows 「%s」 and no pending reply', async (body, note) => {
    const thread = await sendLine('记住我喜欢乌龙茶', [command(200, body)]);
    expect(await within(thread).findByText(note)).toBeTruthy();
    expect(thread.querySelector('[data-live] [aria-live]')).toBeNull();
  });

  it('a dispatch command shows 已开确认卡', async () => {
    const thread = await sendLine('让 Codex 跑一下测试', [command(202, { command: 'dispatch', request_id: 'r1' })]);
    expect(await within(thread).findByText('已弹出派发确认卡')).toBeTruthy();
    expect(thread.querySelector('[data-live] [aria-live]')).toBeNull();
  });

  it('a 409 no_reminder_time stays a failed send that says what was missing', async () => {
    const thread = await sendLine('提醒我', [command(409, { error: 'no_reminder_time' })]);
    expect(await within(thread).findByText(/未能识别提醒时间或提醒事项/)).toBeTruthy();
    expect(thread.querySelector('[data-live]')).toBeNull();
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('with no topic yet the input is there; the first line opens a topic and goes to it', async () => {
    const made = { ...WIRE_CONVERSATIONS.find((c) => c.id === C1)!, id: 'conv-new', title: '', active: true, pinned: false, archived: false };
    let rows: (typeof WIRE_CONVERSATIONS)[number][] = [];
    const b = bridge([
      { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: rows, busy: false } }) },
      { method: 'POST', path: '/conversations', handler: () => ((rows = [made]), { status: 201, body: made }) },
      { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: [], before: null } }) },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 202, body: { line_id: 'line-new', generation: 1 } }) },
    ]);
    const thread = await mount();
    fireEvent.click(await within(thread).findByRole('button', { name: '帮我想想晚饭吃什么' }));
    expect(within(thread).queryByRole('button', { name: /新建对话/ })).toBeNull();
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await waitFor(() => expect(b.of('POST', '/conversations/conv-new/messages')).toHaveLength(1));
    expect(b.calls.filter((c) => c.method === 'POST' && c.path === '/conversations')).toHaveLength(1);
    expect(b.of('POST', '/conversations/conv-new/messages')[0]!.body).toEqual({ text: '帮我想想晚饭吃什么' });
  });

  it('renames, pins and archives with the row revision; undo sends the revision agentd returned', async () => {
    const b = bridge();
    const thread = await mount(`&demo=history&conv=${C2}`);
    await within(thread).findByText(/超时阈值是 1.5 s/);
    const c2 = WIRE_CONVERSATIONS.find((c) => c.id === C2)!;
    menu('HostLink 断线排查', /重命名/);
    const box = within(topics()).getByRole('textbox', { name: '话题名称' });
    fireEvent.change(box, { target: { value: 'HostLink 心跳' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await within(topics()).findByText('HostLink 心跳');
    menu('HostLink 心跳', '置顶');
    await waitFor(() => expect(b.of('PUT', `/conversations/${C2}`)).toHaveLength(2));
    fireEvent.contextMenu(rowOf('HostLink 心跳'), { clientX: 40, clientY: 60 });
    expect(await within(screen.getByRole('menu')).findByRole('menuitem', { name: '取消置顶' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    menu('HostLink 心跳', '归档');
    await waitFor(() => expect(b.of('PUT', `/conversations/${C2}`)).toHaveLength(3));
    // agentd counts the revision up on every write.
    expect(b.of('PUT', `/conversations/${C2}`).map((c) => c.body)).toEqual([
      { expected_version: c2.revision, title: 'HostLink 心跳' },
      { expected_version: c2.revision + 1, pinned: true },
      { expected_version: c2.revision + 2, archived: true },
    ]);
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(b.of('PUT', `/conversations/${C2}`)).toHaveLength(4));
    expect(b.of('PUT', `/conversations/${C2}`)[3]!.body).toEqual({ expected_version: c2.revision + 3, archived: false });
  });

  it('deletes with a JSON body and auto-activates a non-archived non-active conversation on send', async () => {
    const c2 = WIRE_CONVERSATIONS.find((c) => c.id === C2)!;
    let active = false;
    const b = bridge([
      idleList,
      { method: 'POST', path: `/conversations/${C2}/activate`, handler: () => ((active = true), { status: 200, body: { ...c2, active: true } }) },
      { method: 'POST', path: `/conversations/${C2}/messages`, handler: () => (active ? { status: 202, body: { line_id: 'line-c2', generation: 1, run_id: 'run-c2' } } : { status: 409, body: { error: 'conversation_not_active' } }) },
    ]);
    const thread = await mount(`&demo=history&conv=${C2}`);
    await within(thread).findByText(/超时阈值是 1.5 s/);
    fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: '继续查' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await waitFor(() => expect(b.of('POST', `/conversations/${C2}/activate`)).toHaveLength(1));
    expect(b.of('POST', `/conversations/${C2}/activate`)[0]!.body).toEqual({ expected_version: c2.revision });
    // agentd refuses the line until the topic is active, then takes it.
    await waitFor(() => expect(b.of('POST', `/conversations/${C2}/messages`)).toHaveLength(2));
    menu('HostLink 断线排查', /删除/);
    fireEvent.click(within(screen.getByRole('dialog', { name: '确认删除「HostLink 断线排查」？' })).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(b.of('DELETE', `/conversations/${C2}`)).toHaveLength(1));
    expect(b.of('DELETE', `/conversations/${C2}`)[0]!.body).toEqual({ expected_version: c2.revision });
  });

  it('a version conflict says 已在别处更新 and re-reads the list', async () => {
    const b = bridge([{ method: 'PUT', path: '/conversations/:id', handler: () => ({ status: 409, body: { error: 'version_conflict' } }) }]);
    const thread = await mount(`&demo=history&conv=${C2}`);
    await within(thread).findByText(/超时阈值是 1.5 s/);
    const reads = () => b.of('GET', '/conversations?character=si').length;
    const before = reads();
    menu('HostLink 断线排查', '置顶');
    expect(await screen.findByText('未能置顶：已在其他位置更新')).toBeTruthy();
    await waitFor(() => expect(reads()).toBe(before + 1));
  });
});

describe('chat actions', () => {
  async function actionsWith(over: Partial<ChatDeps> = {}, routes: MockRoute[] = []) {
    const b = bridge(routes);
    const pushes: string[] = [];
    const { fromConversation } = await import('../../src/domain');
    const deps: ChatDeps = {
      conv: fromConversation(WIRE_CONVERSATIONS[0]!, NOW),
      character: 'si',
      present: 'si',
      askSwap: async () => true,
      shown: () => null,
      busy: false,
      setFailed: () => {},
      dropFailed: () => {},
      setSending: () => {},
      setNotice: () => {},
      select: () => {},
      editTitle: () => {},
      addReply: () => {},
      settleReply: () => {},
      reload: { list: () => {}, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined },
      push: (m) => void pushes.push(m),
      failSend: false,
      ...over,
    };
    return { b, a: createChatActions(deps), pushes };
  }

  it('queues a side answer as POST /agent/jobs {title, text}', async () => {
    const { b, a } = await actionsWith();
    await a.queueSide('顺便查下 HostLink 断线是哪次提交引入的？');
    expect(b.of('POST', '/agent/jobs')[0]!.body).toEqual({ title: '顺便查下 HostLink 断线…', text: '顺便查下 HostLink 断线是哪次提交引入的？' });
  });

  it('a job start refused with 503 and the runtime says why the kernel is not ready and where to fix it', async () => {
    const { a, pushes } = await actionsWith({}, [
      { method: 'POST', path: '/agent/jobs', handler: () => ({ status: 503, body: { error: 'native_login_required', runtime: 'codex' } }) },
    ]);
    await a.queueSide('顺便查下');
    await waitFor(() => expect(pushes.some((m) => m.includes('当前内核尚未登录') && m.includes('「设置 › AI 引擎」'))).toBe(true));
  });

  it('a job start refused with 503, the runtime and a code with no sentence of its own says the kernel is not ready', async () => {
    const { a, pushes } = await actionsWith({}, [
      { method: 'POST', path: '/agent/jobs', handler: () => ({ status: 503, body: { error: 'kernel_mystery', runtime: 'codex' } }) },
    ]);
    await a.queueSide('顺便查下');
    await waitFor(() => expect(pushes.some((m) => m.includes('内核未就绪'))).toBe(true));
  });

  it('a first line with no conversation opens one for her character with POST /conversations {character_id}', async () => {
    const { b, a } = await actionsWith({ conv: null });
    await a.send('你好');
    expect(b.of('POST', '/conversations').map((c) => [c.path, c.body])[0]).toEqual(['/conversations', { character_id: 'si' }]);
  });

  it.each([
    ['no_task', '当前无运行中的任务'],
    ['scope_revoked', '工作目录授权已撤销'],
  ])('a 409 %s on send says 「%s」 and does not re-read the list', async (code, text) => {
    const failed: string[] = [];
    let lists = 0;
    const { a } = await actionsWith(
      { setFailed: (f) => void failed.push(f.reason), reload: { list: () => void lists++, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined } },
      [{ method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 409, body: { error: code } }) }],
    );
    await a.send('停下');
    expect(failed).toEqual([text]);
    expect(lists).toBe(0);
  });

  it('a 409 conflict on send still re-reads the list', async () => {
    let lists = 0;
    const { a } = await actionsWith(
      { reload: { list: () => void lists++, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined } },
      [{ method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 409, body: { error: 'version_conflict' } }) }],
    );
    await a.send('你好');
    expect(lists).toBe(1);
  });

  it('says 后台服务未运行 only for offline, 已在其他位置更新 for a conflict', () => {
    expect(reasonOf(new AgentdCallError(0, 'offline', undefined, null, 'offline'))).toBe('后台服务未运行');
    expect(reasonOf(new AgentdCallError(409, 'version_conflict', undefined, { error: 'version_conflict' }, 'x'))).toBe('已在其他位置更新');
    expect(reasonOf(new AgentdCallError(0, 'route_class', undefined, null, 'x'))).toBe('请求未获应用批准');
    expect(reasonOf(new AgentdCallError(503, 'native_login_required', undefined, { error: 'native_login_required', runtime: 'codex' }, 'x'))).toBe('内核未就绪');
  });
});

describe('chat stream', () => {
  it('places the waiting requests at their time among the turns, and no task', () => {
    const msgs = chatStream(
      [
        { kind: 'me', at: 10, text: 'a' },
        { kind: 'ai', at: 20, text: 'b', turn_ms: 10 },
        { kind: 'me', at: 30, text: 'c' },
      ],
      [{ id: Q1, since: 15 } as never, { id: 'q2', since: 40 } as never],
    );
    expect(msgs.map((m) => m.kind)).toEqual(['me', 'question', 'ai', 'me', 'question']);
  });
});
