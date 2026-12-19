// 任务页：一路读取失败不拖垮另一路的下拉选项；带 sel 打开时数据晚到不先说「未找到」；新任务在对话里交代，⌘N、create= 与页内新建键人人可用。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireSchedule } from '../../src/domain/schedules';
import i18n from '../../src/i18n';
import { C1, S_5E10, T1 } from '../../src/mock/fixtures/ids';
import { resetSchedules } from '../../src/mock/schedules';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { TasksPage } from '../../src/pages/tasks/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
  pluginsReset();
});

/** The fake bridge, with `answer` taking a path's GET before the mock does (`mock` is the mock's reply); undefined passes it on. */
function install(answer: (path: string, mock: () => Promise<AgentdResponse<unknown>>) => Promise<AgentdResponse<unknown>> | undefined) {
  resetSchedules();
  pluginsOn('personal_agent');
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  const read = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body?: unknown) =>
    (method === 'GET' ? answer(path, () => read(method, path, body)) : undefined) ?? read(method, path, body)) as typeof bridge.agentd.request);
}

function mountTasks(search: string, bottom: HTMLElement | null = null) {
  const root = createRootRoute({
    component: () => (
      <HeaderSlotContext.Provider value={bottom ? { right: null, action: null, bottom } : null}>
        <TasksPage />
        <ToastHost />
      </HeaderSlotContext.Provider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/tasks?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const list = () => screen.findByRole('region', { name: '任务列表' });
/** The page's floating actions, drawn in the page itself, not in the shell's bottom bar. */
const acts = () => document.querySelector<HTMLElement>('[data-tasks-bar]') ?? document.createElement('div');
const detail = () => screen.getByRole('region', { name: '详情' });

describe('tasks page: the editor choices read apart', () => {
  it('a failed scopes read still lists the conversations to report to', async () => {
    install((path) => (path === '/agent/scopes' ? Promise.resolve({ status: 500, body: { error: 'internal' } }) : undefined));
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: /新建定时任务/ }));
    const form = await screen.findByRole('form', { name: /新建/ });
    const conv = within(form).getByLabelText('关联对话') as HTMLSelectElement;
    await waitFor(() => expect([...conv.options].map((o) => o.value)).toContain(C1));
    bottom.remove();
  });

  it('a failed scopes read says 未能读取 with 重试 in the editor and the schedule, and holds 立即运行 of a schedule that needs one', async () => {
    let fail = true;
    const scoped = (mock: () => Promise<AgentdResponse<unknown>>) =>
      mock().then((r) => ({ ...r, body: { schedules: (r.body as { schedules: WireSchedule[] }).schedules.map((s) => (s.schedule_id === 'schedule-1' ? { ...s, scope_id: 'scope-x' } : s)) } }));
    install((path, mock) => (path === '/agent/scopes' && fail ? Promise.resolve({ status: 500, body: { error: 'internal' } }) : path.startsWith('/schedules') ? scoped(mock) : undefined));
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    expect(await within(detail()).findByText('未能读取')).toBeTruthy();
    const run = within(acts()).getByRole('button', { name: '立即运行' });
    expect(run.getAttribute('aria-disabled')).toBe('true');
    expect(run.getAttribute('title')).toBe('未能读取授权资料，无法确认授权是否仍有效');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    expect(within(form).getByText('未能读取')).toBeTruthy();
    fail = false;
    fireEvent.click(within(form).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(within(form).queryByText('未能读取')).toBeNull());
    expect((within(form).getByLabelText('授权资料') as HTMLSelectElement).selectedOptions[0]?.textContent).toBe('原选项当前不可用');
    bottom.remove();
  });
});

describe('tasks page: each number and action once', () => {
  const total = /^\[(\d+|—)\]$/;

  it('a grouped list carries only its groups’ counts; 历史记录 keeps the total by its search box', async () => {
    install(() => undefined);
    for (const tab of ['', '&tab=sched']) {
      mountTasks(tab);
      const l = await list();
      await waitFor(() => expect(l.querySelectorAll('[data-stub="MissionHead"]').length).toBeGreaterThan(0));
      expect(within(l).queryByText(total)).toBeNull();
      cleanup();
    }
    mountTasks('&tab=done');
    const l = await list();
    await waitFor(() => expect(within(l).getByText(total)).toBeTruthy());
    expect(within(l).getByRole('textbox', { name: '搜索历史任务' })).toBeTruthy();
  });

  it('her unhandled proposal is deleted from its own card, not from the bar; once enabled the bar deletes again', async () => {
    install(() => undefined);
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched&sel=schedule-2', bottom);
    await list();
    const enable = await within(detail()).findByRole('button', { name: '启用' });
    expect(within(detail()).getByRole('button', { name: '删除' })).toBeTruthy();
    expect(within(acts()).getByRole('button', { name: '立即运行' })).toBeTruthy();
    expect(within(acts()).queryByRole('button', { name: '删除定时任务' })).toBeNull();
    fireEvent.click(enable);
    await waitFor(() => expect(within(acts()).getByRole('button', { name: '删除定时任务' })).toBeTruthy());
    bottom.remove();
  });
});

describe('tasks page: new tasks are told in the chat', () => {
  const bar = () => document.body.appendChild(document.createElement('div'));
  const rows = () => waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull());

  it('outside 开发者模式 has 派发任务 and 新建定时任务 with no DEV mark, and create=role and ⌘N open the editor', async () => {
    setDevMode(false);
    install(() => undefined);
    const bottom = bar();
    mountTasks('&create=role', bottom);
    await rows();
    expect(await screen.findByRole('form', { name: '派发任务' })).toBeTruthy();
    cleanup();
    bottom.remove();
    const plain = bar();
    mountTasks('', plain);
    await rows();
    expect(screen.queryByRole('form', { name: '派发任务' })).toBeNull();
    const assign = within(acts()).getByRole('button', { name: /派发任务/ });
    expect(assign.querySelector('[data-stub="DevMark"]')).toBeNull();
    fireEvent.click(assign);
    expect(await screen.findByRole('form', { name: '派发任务' })).toBeTruthy();
    cleanup();
    plain.remove();
    const keyed = bar();
    mountTasks('', keyed);
    await rows();
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    expect(await screen.findByRole('form', { name: '派发任务' })).toBeTruthy();
    cleanup();
    keyed.remove();
    const sched = bar();
    mountTasks('&tab=sched', sched);
    await within(await list()).findByText('日报');
    expect(within(acts()).getByRole('button', { name: /新建定时任务/ })).toBeTruthy();
    sched.remove();
  });

  it('outside 开发者模式 an empty 进行中 and 定时 say to tell her in the chat, and 打开对话 goes there', async () => {
    setDevMode(false);
    install(() => undefined);
    mountTasks('&state=empty');
    expect(await screen.findByText(/^在对话中向.+交代需要处理的事项/)).toBeTruthy();
    const talk = screen.getByRole('button', { name: '打开对话' });
    expect(talk.hasAttribute('data-dormant')).toBe(false);
    fireEvent.click(talk);
    expect(window.location.hash).toMatch(/^#\/chat\?/);
    cleanup();
    mountTasks('&tab=sched&state=empty');
    expect(await screen.findByText(/每周五下午整理周报/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开对话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /新建定时任务/ })).toBeTruthy();
  });

  it('with chat off an empty 进行中 and 定时 say to turn it on first, and a locked 打开对话 goes to its switch', async () => {
    setDevMode(false);
    install(() => undefined);
    setPlugins({ [pluginKey('personal_agent')]: true, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    mountTasks('&state=empty');
    expect(await screen.findByText(/^请先在「功能」中开启「AI 对话」，即可在对话中向.+交代任务/)).toBeTruthy();
    const talk = screen.getByRole('button', { name: '打开对话' });
    expect(talk.hasAttribute('data-dormant')).toBe(true);
    expect(talk.getAttribute('data-icon')).toBe('lock');
    expect(talk.getAttribute('title')).toBe('已关闭：请在「功能」开启「AI 对话」');
    fireEvent.click(talk);
    expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.light_ai/);
    cleanup();
    mountTasks('&tab=sched&state=empty');
    expect(await screen.findByText(/^请先在「功能」中开启「AI 对话」，即可在对话中向.+提出定时需求/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开对话' }).hasAttribute('data-dormant')).toBe(true);
  });

  it('outside 开发者模式 编辑 on a schedule still opens the editor', async () => {
    setDevMode(false);
    install(() => undefined);
    const bottom = bar();
    mountTasks('&tab=sched&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    expect(within(form).getByRole('radiogroup', { name: '触发' })).toBeTruthy();
    bottom.remove();
  });

  it('in 开发者模式 keeps 派发任务, and ⌘N opens the editor', async () => {
    setDevMode(true);
    install(() => undefined);
    const bottom = bar();
    mountTasks('', bottom);
    await rows();
    expect(within(acts()).getByRole('button', { name: /派发任务/ })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    expect(await screen.findByRole('form', { name: '派发任务' })).toBeTruthy();
    bottom.remove();
  });

  it('turning 开发者模式 off keeps a new draft and an open schedule edit', async () => {
    setDevMode(true);
    install(() => undefined);
    const bottom = bar();
    mountTasks('', bottom);
    await rows();
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    const form = await screen.findByRole('form', { name: '派发任务' });
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '迁移桌面层' } });
    act(() => setDevMode(false));
    expect(screen.getByRole('form', { name: '派发任务' })).toBeTruthy();
    expect((within(form).getByLabelText('标题') as HTMLInputElement).value).toBe('迁移桌面层');
    cleanup();
    bottom.remove();
    setDevMode(true);
    const sched = bar();
    mountTasks('&tab=sched&sel=schedule-1', sched);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    await screen.findByRole('form', { name: /编辑定时任务/ });
    act(() => setDevMode(false));
    expect(screen.getByRole('form', { name: /编辑定时任务/ })).toBeTruthy();
    sched.remove();
  });
});

describe('tasks page: a bare sel waits for its tab', () => {
  it('opening a schedule by sel says nothing of 未找到 while the schedules are still on their way', async () => {
    let land: () => void = () => {};
    const late = new Promise<void>((r) => (land = r));
    install((path, mock) => (path.startsWith('/schedules') ? late.then(mock) : undefined));
    mountTasks('&sel=schedule-1');
    await list();
    // The task list lands while the schedules wait.
    await waitFor(() => expect(vi.mocked(window.agenticComplex!.agentd.request).mock.calls.some(([, p]) => p.startsWith('/agent/tasks'))).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
    await act(async () => land());
    // The detail section remounts once the tab is known.
    await waitFor(() => expect(within(detail()).getAllByText('日报').length).toBeGreaterThan(0), { timeout: 3000 });
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
  });

  it('with only 智能体会话 on, a session named by sel lists at once instead of waiting for schedules it never reads', async () => {
    install(() => undefined);
    setPlugins({ [pluginKey('personal_agent')]: false, [pluginKey('coding_sessions')]: true });
    mountTasks(`&sel=${encodeURIComponent(S_5E10)}`);
    const l = await list();
    await waitFor(() => expect(l.querySelector('[data-row]')).not.toBeNull(), { timeout: 3000 });
    expect(l.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe('tasks page: with 派发任务和定时任务 off', () => {
  const codingOnly = () => setPlugins({ [pluginKey('personal_agent')]: false, [pluginKey('coding_sessions')]: true });

  it('schedules read before it went off are not shown for a sel that names one', async () => {
    install(() => undefined);
    pluginsOn('personal_agent', 'coding_sessions');
    mountTasks('&sel=schedule-1');
    await waitFor(() => expect(within(detail()).getAllByText('日报').length).toBeGreaterThan(0), { timeout: 3000 });
    act(() => codingOnly());
    await waitFor(() => expect(within(detail()).queryAllByText('日报')).toHaveLength(0));
    expect(within(detail()).queryByRole('button', { name: '启用' })).toBeNull();
  });

  it('⌘N is left to the shell', async () => {
    install(() => undefined);
    codingOnly();
    mountTasks('');
    await list();
    expect(fireEvent.keyDown(document, { key: 'n', metaKey: true })).toBe(true);
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('an empty 进行中 with only coding sessions says where sessions come from', async () => {
    install(() => undefined);
    codingOnly();
    mountTasks('&state=empty');
    expect(await screen.findByText(i18n.t('tasks:page.emptyCode'))).toBeTruthy();
  });

  it('the page gate names both switches that open the page', () => {
    setPlugins({ [pluginKey('personal_agent')]: false, [pluginKey('coding_sessions')]: false });
    render(<TasksGate />);
    const text = document.body.textContent ?? '';
    expect(text).toContain(i18n.t('plugins:personal_agent'));
    expect(text).toContain(i18n.t('plugins:coding_sessions'));
  });
});

describe('tasks page: moving with the arrow keys', () => {
  it('a rejection note opened on one review is not open on the next one reached by ↑/↓', async () => {
    install(() => undefined);
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks(`&sel=${encodeURIComponent(T1)}`, bottom);
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)).not.toBeNull());
    fireEvent.click(within(acts()).getByRole('button', { name: '驳回' }));
    expect(await screen.findByRole('heading', { name: /^驳回 v/ })).toBeTruthy();
    const rows = [...document.querySelectorAll('[data-row]')].map((r) => r.getAttribute('data-row'));
    const last = rows.indexOf(T1) === rows.length - 1;
    fireEvent.keyDown(document, { key: last ? 'ArrowUp' : 'ArrowDown' });
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)?.getAttribute('aria-pressed')).toBe('false'));
    fireEvent.keyDown(document, { key: last ? 'ArrowDown' : 'ArrowUp' });
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)?.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.queryByRole('heading', { name: /^驳回 v/ })).toBeNull();
    bottom.remove();
  });
});

describe('tasks page: F 补充说明', () => {
  it('F opens the note of the task waiting on her question, as its key hint in the foot does', async () => {
    install(() => undefined);
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks(`&sel=${encodeURIComponent(T1)}`, bottom);
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)).not.toBeNull());
    const hint = await waitFor(() => within(acts()).getByRole('button', { name: '补充说明' }));
    expect(hint.getAttribute('aria-keyshortcuts')).toBe('F');
    expect(document.querySelector('[data-task-note]')).toBeNull();
    fireEvent.keyDown(document, { key: 'f' });
    await waitFor(() => expect(document.querySelector('[data-task-note]')).not.toBeNull());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('[data-task-note]')).toBeNull());
    fireEvent.click(hint);
    await waitFor(() => expect(document.querySelector('[data-task-note]')).not.toBeNull());
    bottom.remove();
  });
});
