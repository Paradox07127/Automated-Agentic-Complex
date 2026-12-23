import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireTurn } from '../../src/domain';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { WIRE_TURNS } from './chatTurns';
import { C1, C2 } from '../../src/mock/fixtures/ids';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
import { ChatPage } from '../../src/pages/chat/Page';
import { ToastHost } from '../../src/shell/toast';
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

  it('a line that ends reads only the newest page of turns again, keeping the older ones loaded', async () => {
    const older: WireTurn = { ...WIRE_TURNS[0]!, id: 120, turn_id: 'tr1', user_text: '上周的周报也在吗？', reply: '在，放在 2026-W43。' };
    const later: WireTurn = { ...WIRE_TURNS[1]!, id: 310, turn_id: 'line-new', user_text: '再加一份月报', reply: '好的，月报也放进去。' };
    let landed = false;
    const b = bridge([
      {
        method: 'GET',
        path: '/conversations/:id/turns',
        handler: ({ query }) => ({ status: 200, body: query.get('before') === '301' ? { turns: [older], before: null } : { turns: landed ? [...WIRE_TURNS, later] : WIRE_TURNS, before: 301 } }),
      },
    ]);
    const thread = await mount();
    fireEvent.click(await within(thread).findByRole('button', { name: '加载更早的消息' }));
    await within(thread).findByText('上周的周报也在吗？');
    const newest = () => b.of('GET', `/conversations/${C1}/turns`).filter((c) => !c.path.includes('before=')).length;
    const reads = newest();
    landed = true;
    b.emit('line', { line_id: 'line-new', conversation_id: C1, final: true, text_delta: '' });
    expect(await within(thread).findByText('再加一份月报')).toBeTruthy();
    expect(newest()).toBe(reads + 1);
    expect(b.of('GET', `/conversations/${C1}/turns?before=301`)).toHaveLength(1);
    expect(within(thread).getByText('上周的周报也在吗？')).toBeTruthy();
    expect(within(thread).getByText('按项目分组，不要按日期。')).toBeTruthy();
  });

  it('a line that ends while an older page is still loading stays shown once that page lands', async () => {
    const older: WireTurn = { ...WIRE_TURNS[0]!, id: 120, turn_id: 'tr1', user_text: '上周的周报也在吗？', reply: '在，放在 2026-W43。' };
    const oldest: WireTurn = { ...WIRE_TURNS[0]!, id: 50, turn_id: 'tr0', user_text: '上个月的也要', reply: '找到了。' };
    const later: WireTurn = { ...WIRE_TURNS[1]!, id: 310, turn_id: 'line-new', user_text: '再加一份月报', reply: '好的，月报也放进去。' };
    let landed = false;
    let release: (() => void) | null = null;
    const b = bridge([
      {
        method: 'GET',
        path: '/conversations/:id/turns',
        handler: async ({ query }) => {
          if (query.get('before') === '301') return { status: 200, body: { turns: [older], before: 120 } };
          if (query.get('before') === '120') {
            await new Promise<void>((r) => (release = r));
            return { status: 200, body: { turns: [oldest], before: null } };
          }
          return { status: 200, body: { turns: landed ? [...WIRE_TURNS, later] : WIRE_TURNS, before: 301 } };
        },
      },
    ]);
    const thread = await mount();
    fireEvent.click(await within(thread).findByRole('button', { name: '加载更早的消息' }));
    await within(thread).findByText('上周的周报也在吗？');
    fireEvent.click(within(thread).getByRole('button', { name: '加载更早的消息' }));
    await waitFor(() => expect(release).not.toBeNull());
    landed = true;
    b.emit('line', { line_id: 'line-new', conversation_id: C1, final: true, text_delta: '' });
    expect(await within(thread).findByText('再加一份月报')).toBeTruthy();
    await act(async () => release!());
    await new Promise((r) => setTimeout(r, 50));
    expect(within(thread).getByText('再加一份月报')).toBeTruthy();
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

  it('says why the messages could not be read, without the raw code outside developer mode', async () => {
    localStorage.setItem('ef.devMode', '0');
    onTestFinished(() => localStorage.removeItem('ef.devMode'));
    bridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 400, body: { error: 'odd_refusal' } }) }]);
    await mount();
    const bar = await screen.findByRole('alert');
    expect(bar.textContent).toContain('读取对话记录失败：请求参数无效或不被接受');
    expect(within(bar).queryByRole('button', { name: '错误码' })).toBeNull();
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
});

describe('chat writes', () => {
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

  it.each([
    ['静音', { command: 'mute' }],
    ['拒绝', { command: 'deny', request_id: 'r1' }],
  ])('a %s command shows the line and a local confirmation, with no pending reply', async (text, body) => {
    const thread = await sendLine(text, [command(200, body)]);
    expect(await within(thread).findByText('已处理')).toBeTruthy();
    const live = thread.querySelector<HTMLElement>('[data-live]')!;
    expect(within(live).getByText(text)).toBeTruthy();
    expect(thread.querySelector('[data-live] [aria-live]')).toBeNull();
  });

  it('a 409 no_pending_approval stays a failed send that says what was missing', async () => {
    const thread = await sendLine('拒绝', [command(409, { error: 'no_pending_approval' })]);
    expect(await within(thread).findByText(/当前无待处理的审批/)).toBeTruthy();
    expect(thread.querySelector('[data-live]')).toBeNull();
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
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

  it('deletes with the version in a JSON body', async () => {
    const c2 = WIRE_CONVERSATIONS.find((c) => c.id === C2)!;
    const b = bridge([idleList]);
    const thread = await mount(`&demo=history&conv=${C2}`);
    await within(thread).findByText(/超时阈值是 1.5 s/);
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

  it('放进后台 pressed again after a lost answer sends the same Idempotency-Key, and a new one once agentd took it', async () => {
    const { a } = await actionsWith();
    const answers = [{ status: 0, body: null, error: { code: 'timeout', detail: 'agentd did not answer in time' } }];
    const spy = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async () => (answers.shift() ?? { status: 202, body: { job_id: 'a'.repeat(32) } }) as never);
    for (let i = 0; i < 3; i++) await a.queueSide('顺便查下');
    const keys = spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/agent/jobs').map((c) => c[3]?.['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBeTruthy();
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('a job start refused with 503 and the runtime says why the kernel is not ready and where to fix it', async () => {
    const { a, pushes } = await actionsWith({}, [
      { method: 'POST', path: '/agent/jobs', handler: () => ({ status: 503, body: { error: 'native_login_required', runtime: 'codex' } }) },
    ]);
    await a.queueSide('顺便查下');
    await waitFor(() => expect(pushes.some((m) => m.includes('当前 AI 引擎尚未登录') && m.includes('「设置 › AI 引擎」'))).toBe(true));
  });
});
