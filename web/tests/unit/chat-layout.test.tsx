import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { MESSAGES, NOW, WIRE_CONVERSATIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { ChatBar, type ChatBarProps } from '../../src/pages/chat/ChatBar';
import { MessageList } from '../../src/pages/chat/MessageList';
import { ChatPage } from '../../src/pages/chat/Page';
import { ToastHost } from '../../src/shell/toast';
import { C1, C6 } from '../../src/mock/fixtures/ids';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

// The run state is in the header, the task opens in the right column (not a Sheet), tool rows and the
// inline task are the prototype's own rows, and a page with no topic offers the input with example lines.

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

/** A native-like bridge serving the mock routes plus `routes`; the clock reads the fixtures' NOW. */
function bridgeWith(routes: MockRoute[]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
}

const idle: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };

async function mountChat(search: string) {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('region', { name: '消息' });
}

async function mountDefault() {
  const thread = await mountChat('');
  await within(thread).findByText('按项目分组，不要按日期。');
  return thread;
}

const list = (messages = MESSAGES[C1] ?? []) =>
  render(
    <MessageList
      messages={messages}
      view={null}
      roleName="示例乙"
      now={NOW}
      answered={{}}
      cancelled={{}}
      stopped={{}}
      frontTitle="整理本周提交周报"
      memsOf={() => ({ mems: [], learned: [] })}
      onOpenDrawer={() => {}}
      onAnswer={() => {}}
      onCancelQuestion={() => {}}
      onQueueSide={() => {}}
    />,
  ).container;

describe('chat: run state', () => {
  it('shows the header status and 停止', async () => {
    await mountDefault();
    expect(screen.getByText(/^执行中/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
  });

  const bar = (p: Partial<ChatBarProps>) => render(<ChatBar tabs={null} status elsewhere={false} run={null} canStop={false} doneSteps={0} totalSteps={0} onStop={() => {}} {...p} />).container;

  it('shows no run state and no 停止 while nothing runs, only 声线', () => {
    const c = bar({});
    expect(c.textContent).toBe('声线');
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('says she works in another chat, with nothing to stop here', () => {
    bar({ elsewhere: true });
    expect(screen.getByText('角色在其他对话中执行')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('keeps 停止朗读 while she speaks with nothing running', () => {
    bar({ onStopSpeech: () => {} });
    expect(screen.getByRole('button', { name: '停止朗读' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });
});

describe('chat: the task opens in the right column', () => {
  it('is closed by default and opens from the inline task, closing with its 关闭 key', async () => {
    await mountDefault();
    expect(screen.queryByRole('complementary', { name: '任务' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^任务 整理本周提交周报/ }));
    const col = screen.getByRole('complementary', { name: '任务' });
    expect(within(col).getByRole('heading', { name: '整理本周提交周报' })).toBeTruthy();
    fireEvent.click(within(col).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('complementary', { name: '任务' })).toBeNull();
  });

  it('opens on the demos that show a task state', async () => {
    await mountChat('&demo=reject');
    expect(await screen.findByRole('complementary', { name: '任务' })).toBeTruthy();
  });
});

describe('chat: tool calls and the inline task', () => {
  // Turns carry no tool calls, so the stream component is checked with the fixture's tool messages.
  it('renders each tool call as a folded row with a duration bar; its output unfolds', () => {
    const thread = list();
    const rows = thread.querySelectorAll<HTMLElement>('[data-kind="tool"]');
    expect(rows).toHaveLength(3);
    const row = within(rows[0]!).getByRole('button', { expanded: false });
    expect(within(rows[0]!).getByRole('img', { name: /^耗时/ })).toBeTruthy();
    fireEvent.click(row);
    expect(rows[0]!.querySelector('[data-selectable]')).toBeTruthy();
  });

  // The run row carries no plan here, so the step cells stay out; the plan case is in chat-wiring.
  it('shows the inline task with its title, state and 查看任务', async () => {
    const thread = await mountDefault();
    const task = thread.querySelector<HTMLElement>('[data-kind="task"]');
    expect(task?.textContent).toMatch(/整理本周提交周报.*查看任务/);
  });
});

describe('chat: read-only side answers', () => {
  it('say 只读, link up to the foreground task and offer 派发任务', () => {
    const thread = list();
    const side = thread.querySelector<HTMLElement>('[data-kind="side"]')!;
    expect(within(side).getByText('只读')).toBeTruthy();
    expect(within(side).getByRole('button', { name: '↑ 触发时前台：整理本周提交周报' })).toBeTruthy();
    expect(within(side).getByRole('button', { name: /派发任务/ })).toBeTruthy();
  });

  it('turns 派发任务 off with its reason when her character is not on the desktop', () => {
    const queued = vi.fn();
    const side = render(
      <MessageList messages={MESSAGES[C1] ?? []} view={null} roleName="示例乙" now={NOW} answered={{}} cancelled={{}} stopped={{}} frontTitle="整理本周提交周报" memsOf={() => ({ mems: [], learned: [] })} onOpenDrawer={() => {}} onAnswer={() => {}} onCancelQuestion={() => {}} onQueueSide={queued} queueOff="角色不在桌面上" />,
    ).container.querySelector<HTMLElement>('[data-kind="side"]')!;
    const btn = within(side).getByRole('button', { name: /派发任务/ });
    fireEvent.click(btn);
    expect(queued).not.toHaveBeenCalled();
    expect(side.textContent).toContain('角色不在桌面上');
  });
});

describe('chat: no topic yet', () => {
  it('offers the input and three everyday lines, no 新建对话 step; a line goes into the input', async () => {
    const thread = await mountChat('&state=empty');
    expect(within(thread).queryByText('尚无对话')).toBeNull();
    expect(within(thread).queryByRole('button', { name: /新建对话/ })).toBeNull();
    const lines = ['早上好呀', '今天有点累，陪我聊聊天', '帮我想想晚饭吃什么'];
    for (const name of lines) expect(within(thread).getByRole('button', { name })).toBeTruthy();
    // The input is hers: a line picked before her tab is known would stay with the tab shown then.
    await waitFor(() => expect(within(screen.getByRole('tablist', { name: '角色' })).getByRole('tab', { name: /^示例乙/ }).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(within(thread).getByRole('button', { name: lines[1] }));
    expect((within(thread).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe(lines[1]);
  });
});

describe('chat: kernel not ready', () => {
  it('names the kernel with its settings link and leaves the input on: agentd picks the route', async () => {
    const codex = WIRE_RUNTIME.installed_runtimes.find((r) => r.backend === 'codex')!;
    const loggedOut = { ...codex, authenticated: false };
    bridgeWith([
      {
        method: 'GET',
        path: '/character/runtime',
        handler: () => ({ status: 200, body: { ...WIRE_RUNTIME, ready: false, error: 'native_login_required', selected_runtime: loggedOut, installed_runtimes: [WIRE_RUNTIME.installed_runtimes[0], loggedOut] } }),
      },
    ]);
    const thread = await mountChat('&demo=kernel');
    const title = await within(thread).findByText('内核未就绪');
    const block = title.closest<HTMLElement>('[role="alert"]')!;
    expect(block.textContent).toContain('Codex 未就绪');
    expect(within(block).getByRole('link', { name: '设置 › AI 引擎' }).getAttribute('href')).toBe('#/settings?group=kernel');
    expect((within(thread).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('after a native_login_required send, 重新检测 in the no-model notice rereads with refresh=1', async () => {
    const codex = WIRE_RUNTIME.installed_runtimes.find((r) => r.backend === 'codex')!;
    const loggedOut = { ...codex, authenticated: false };
    let loggedIn = true;
    bridgeWith([
      idle,
      {
        method: 'GET',
        path: '/character/runtime',
        handler: () => ({ status: 200, body: loggedIn ? WIRE_RUNTIME : { ...WIRE_RUNTIME, ready: false, error: 'native_login_required', selected_runtime: loggedOut, installed_runtimes: [WIRE_RUNTIME.installed_runtimes[0], loggedOut] } }),
      },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 503, body: { error: 'native_login_required', runtime: 'codex' } }) },
    ]);
    const spy = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const thread = await mountDefault();
    const input = within(thread).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    loggedIn = false;
    fireEvent.change(input, { target: { value: '在吗' } });
    fireEvent.click(within(thread).getByRole('button', { name: '发送' }));
    const notice = (await within(thread).findByText(/尚无可用模型|无可用模型/)).closest<HTMLElement>('[role="status"]')!;
    expect(input.disabled).toBe(false);
    loggedIn = true;
    fireEvent.click(within(notice).getByRole('button', { name: '重新检测' }));
    await waitFor(() => expect(spy.mock.calls.some(([m, p]) => m === 'GET' && p === '/character/runtime?refresh=1')).toBe(true));
    // The failed line outlives the page; the next case starts without it.
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('rereads an unready runtime when the window regains focus', async () => {
    const codex = WIRE_RUNTIME.installed_runtimes.find((r) => r.backend === 'codex')!;
    const loggedOut = { ...codex, authenticated: false };
    let loggedIn = false;
    bridgeWith([
      idle,
      {
        method: 'GET',
        path: '/character/runtime',
        handler: () => ({ status: 200, body: loggedIn ? WIRE_RUNTIME : { ...WIRE_RUNTIME, ready: false, error: 'native_login_required', selected_runtime: loggedOut, installed_runtimes: [WIRE_RUNTIME.installed_runtimes[0], loggedOut] } }),
      },
    ]);
    const thread = await mountDefault();
    await within(thread).findByText('内核未就绪');
    loggedIn = true;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(within(thread).queryByText('内核未就绪')).toBeNull());
    focusManager.setFocused(undefined);
  });

  it('rereads an unready runtime on its own, so a kernel that was still starting clears its notice', async () => {
    let started = false;
    bridgeWith([
      idle,
      { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: started ? WIRE_RUNTIME : { ...WIRE_RUNTIME, ready: false } }) },
    ]);
    // This clock drives the reread interval; findBy* would wait on it too, so the page settles through advanceTimersByTimeAsync.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={createRouter({ routeTree: createRootRoute({ component: ChatPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) })} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
    const thread = screen.getByRole('region', { name: '消息' });
    expect(within(thread).getByText('内核未就绪')).toBeTruthy();
    started = true;
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(within(thread).queryByText('内核未就绪')).toBeNull();
  });

  const piRuntime = (error: string | null) => ({ ...WIRE_RUNTIME, backend: 'pi' as const, ready: false, error, selected_runtime: null });

  it('Pi without a model connection shows 未接入 over the input with its settings button', async () => {
    bridgeWith([idle, { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: piRuntime('pi_connection_missing') }) }]);
    const thread = await mountDefault();
    const notice = (await within(thread).findByText(/尚无可用模型|无可用模型/)).closest<HTMLElement>('[role="status"]')!;
    expect(notice.textContent).toContain('未接入');
    expect(within(notice).getByRole('button', { name: /前往配置/ })).toBeTruthy();
    expect(within(thread).queryByText('内核未就绪')).toBeNull();
  });

  it('Pi not ready for another reason keeps the kernel block, without the no-model notice', async () => {
    bridgeWith([idle, { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: piRuntime(null) }) }]);
    const thread = await mountDefault();
    expect(await within(thread).findByText('内核未就绪')).toBeTruthy();
    expect(within(thread).queryByText(/尚无可用模型|无可用模型/)).toBeNull();
  });
});

describe('chat: archived conversations', () => {
  it('opens an archived conversation by title, without its id', async () => {
    render(<ToastHost />);
    await mountDefault();
    fireEvent.click(screen.getByRole('button', { name: /已归档 3/ }));
    fireEvent.click(screen.getByText('九月旅行计划').closest('[data-topic]')!);
    const thread = screen.getByRole('region', { name: '消息' });
    expect(await within(thread).findByText('已归档对话')).toBeTruthy();
    expect(within(thread).getByRole('button', { name: '恢复对话' })).toBeTruthy();
    expect(document.body.textContent).not.toContain(C6);
  });
});
