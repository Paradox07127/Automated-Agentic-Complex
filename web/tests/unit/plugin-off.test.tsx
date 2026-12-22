// agentd's 409 plugin_off is no edit conflict, and a page whose plug-in agentd still has off shows no list, no error and nothing to create.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { AgentdCallError, isConflict } from '../../src/bridge/agentd';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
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
