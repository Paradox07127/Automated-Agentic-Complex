// A feature whose plug-in is off reads nothing and says 已关闭, and agentd's 409 plugin_off for it is no edit conflict and shows nothing.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { AgentdCallError, isConflict } from '../../src/bridge/agentd';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { OverviewPage } from '../../src/pages/overview/Page';
import { TasksPage } from '../../src/pages/tasks/Page';
import { failMessage } from '../../src/pages/tasks/actions';
import { getPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
});

const pluginOff = () => new AgentdCallError(409, 'plugin_off', undefined, { error: 'plugin_off', plugin: 'coding_sessions' }, 'plugin_off');

/** As agentd through the shell: a route answers 409 plugin_off unless one of its plug-ins runs; `running` defaults to the page's switches. */
function asAgentd(running?: readonly PluginId[]) {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  const paths: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    const p = path.split('?')[0]!;
    paths.push(p);
    const owners = PLUGINS.filter((x) => (x.agentd.routes as readonly string[]).some((r) => p === r || p.startsWith(`${r}/`)));
    const on = (id: PluginId) => (running ? running.includes(id) || id === 'light_ai' : getPlugins()[id]);
    if (owners.length > 0 && !owners.some((x) => on(x.id))) return { status: 409, body: { error: 'plugin_off', plugin: owners[0]!.id }, error: { code: 'plugin_off' } } as never;
    return (await real(method, path, body)) as never;
  });
  return paths;
}

function mount(Page: ComponentType, search = '') {
  const root = createRootRoute({
    component: () => (
      <>
        <Page />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** The reads a page starts on mount have answered. */
const settle = () => act(async () => new Promise((r) => setTimeout(r, 300)));

describe('409 plugin_off', () => {
  it('is no edit conflict: a write that gets it says nothing', () => {
    expect(failMessage(pluginOff())).toBeNull();
    expect(isConflict(pluginOff())).toBe(false);
    expect(failMessage(new AgentdCallError(409, 'version_conflict', undefined, null, ''))).toBe('已在其他位置更新');
  });
});

describe('每日简报 with 智能体会话 off', () => {
  it('keeps 进行中 for 派发任务与定时任务 with nothing about coding sessions and no 已在其他位置更新', async () => {
    pluginsOn('daily_brief', 'personal_agent');
    asAgentd();
    mount(OverviewPage);
    const run = await screen.findByRole('region', { name: '进行中' }, { timeout: 3000 });
    await settle();
    expect(within(run).queryByRole('alert')).toBeNull();
    expect(within(run).queryByText(/智能体/)).toBeNull();
    expect(document.body.textContent).not.toContain('已在其他位置更新');
    expect(within(run).getByRole('button', { name: /^定时任务/ })).toBeTruthy();
  });

  it('shows 进行中 as 已关闭 without 定时任务 or their reads with 派发任务与定时任务 off too, and the action band has 屏幕识读 off', async () => {
    pluginsOn('daily_brief');
    const paths = asAgentd();
    mount(OverviewPage);
    await screen.findByRole('region', { name: '待处理' }, { timeout: 3000 });
    await settle();
    expect(screen.queryByRole('region', { name: '进行中' })).toBeNull();
    expect(screen.getByRole('status', { name: '进行中' }).textContent).toContain('已关闭');
    expect(screen.queryByRole('button', { name: /^定时任务/ })).toBeNull();
    expect(paths).not.toContain('/schedules');
    const band = screen.getByRole('toolbar', { name: '常用操作' });
    expect(within(band).getAllByRole('button').map((b) => b.textContent?.replace(/[⌃⌥⌘].*$/, ''))).toEqual(['快速输入', '屏幕识读', '命令面板']);
    expect(within(band).getByRole('button', { name: /^屏幕识读/ }).getAttribute('title')).toBe('已关闭：请在设置中开启「屏幕识读」');
    expect(document.body.textContent).not.toContain('已在其他位置更新');
  });

  it('reads neither 智能体会话 nor 派发任务与定时任务 for the task desk and names no 智能体会话 on the page while both are off', async () => {
    pluginsOn('daily_brief');
    const paths = asAgentd();
    mount(OverviewPage);
    await screen.findByRole('region', { name: '待处理' }, { timeout: 3000 });
    await settle();
    for (const p of ['/sessions', '/agent/runs', '/tasks', '/agent/goals']) expect(paths).not.toContain(p);
    expect(screen.getByRole('region', { name: '今日对话' })).toBeTruthy();
    // 今日一句 is today.ts's summary sentence, which counts the snapshot's coding sessions whatever the plug-ins.
    const line = screen.getByRole('region', { name: '今日摘要' }).textContent ?? '';
    // 进行中's 已关闭 strip names the switch.
    const off = screen.getByRole('status', { name: '进行中' }).textContent ?? '';
    expect(document.body.textContent?.replace(line, '').replace(off, '')).not.toContain('智能体会话');
  });

  it('reads the task desk again once 派发任务与定时任务 and 智能体会话 turn on after the page read', async () => {
    pluginsOn('daily_brief');
    const paths = asAgentd(['daily_brief', 'personal_agent', 'coding_sessions']);
    mount(OverviewPage);
    await screen.findByRole('region', { name: '待处理' }, { timeout: 3000 });
    await settle();
    act(() => pluginsOn('daily_brief', 'personal_agent', 'coding_sessions'));
    await settle();
    for (const p of ['/sessions', '/agent/runs', '/schedules']) expect(paths).toContain(p);
    for (const p of ['/tasks', '/agent/goals']) expect(paths).not.toContain(p);
  });

  it('offers 屏幕识读 in the action band once 屏幕识读 is on; 派发任务 is on the tasks page, not here', async () => {
    pluginsOn('daily_brief', 'personal_agent', 'screen_reading');
    asAgentd();
    mount(OverviewPage);
    const band = await screen.findByRole('toolbar', { name: '常用操作' });
    expect(within(band).getAllByRole('button').map((b) => b.textContent?.replace(/[⌃⌥⌘].*$/, ''))).toEqual(['快速输入', '屏幕识读', '命令面板']);
  });

  it('shows no error in 进行中 while agentd still has 智能体会话 and 派发任务与定时任务 off after they were switched on', async () => {
    pluginsOn('daily_brief', 'personal_agent', 'coding_sessions');
    const paths = asAgentd(['daily_brief']);
    mount(OverviewPage);
    const run = await screen.findByRole('region', { name: '进行中' }, { timeout: 3000 });
    await settle();
    expect(paths).toContain('/sessions');
    expect(within(run).queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('已在其他位置更新');
  });
});

describe('任务页「定时」 while agentd still has 派发任务与定时任务 off', () => {
  it('shows no list, no error and nothing to create', async () => {
    pluginsOn('personal_agent');
    asAgentd([]);
    mount(TasksPage, '&tab=sched');
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('已在其他位置更新');
    expect(screen.queryByRole('button', { name: '新建定时任务' })).toBeNull();
    expect(screen.queryByRole('option')).toBeNull();
  });
});
