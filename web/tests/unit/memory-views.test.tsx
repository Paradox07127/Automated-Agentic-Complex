// 记忆页的页签：档案（默认）、项目、回顾，开发者模式里还有管线；来源占比和整理批次去了管线。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { MemoryTaskResponse, MemoryTasksResponse } from '../../src/bridge/agentd-routes.generated';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { MemoryPage } from '../../src/pages/memory/Page';
import { setDevMode } from '../../src/shell/devMode';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  window.location.hash = '';
});

function mount(search = '') {
  window.location.hash = `#/memory?still=1${search}`;
  const root = createRootRoute({
    component: () => (
      <>
        <MemoryPage />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const qc = createQueryClient();
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return qc;
}

const projects = () => [...document.querySelectorAll('[data-project]')].map((r) => r.getAttribute('data-project'));
const tab = (name: string) => screen.findByRole('tab', { name: new RegExp(`^${name}`) }, { timeout: 3000 });
/** Waits for a toast pushed after this call; the shell's toast queue is module state, so an earlier case's toast may still show. */
const toastSince = (text: string) => {
  const old = new Set(screen.queryAllByText(text));
  return () => waitFor(() => expect(screen.getAllByText(text).some((e) => !old.has(e))).toBe(true));
};

describe('记忆页', () => {
  it('opens on 档案; the tabs are 档案, 项目 and 回顾, and 管线 in 开发者模式', async () => {
    setDevMode(true);
    mount();
    expect((await tab('档案')).getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-label'))).toEqual(['档案', '项目', '回顾', '管线']);
    expect(await screen.findByRole('complementary', { name: /^待确认记忆：/ }, { timeout: 3000 })).toBeTruthy();
  });

  it('with the default plug-ins 项目 and 回顾 carry a padlock for their icon and still open; with every plug-in on no tab does', async () => {
    pluginsReset();
    mount();
    for (const name of ['项目', '回顾']) {
      const t = await tab(name);
      expect(t.querySelector('[data-icon="lock"]'), name).toBeTruthy();
      expect(t.getAttribute('aria-description'), name).toMatch(/^已关闭/);
    }
    expect((await tab('档案')).querySelector('[data-icon="lock"]')).toBeNull();
    fireEvent.click(await tab('回顾'));
    expect((await tab('回顾')).getAttribute('aria-selected')).toBe('true');
    expect((await tab('回顾')).querySelector('[data-icon="lock"]')).toBeTruthy();
    expect((await screen.findByRole('status', { name: '屏幕感知' })).textContent).toContain('屏幕感知尚未开启。请在「功能 › 屏幕感知」中开启，');
    cleanup();
    pluginsOn();
    mount();
    await tab('档案');
    expect(document.querySelector('[role="tab"] [data-icon="lock"]')).toBeNull();
    expect(document.querySelector('[role="tab"][aria-description]')).toBeNull();
  });

  it('回顾 lists the records; a record opens in the detail column and its evidence opens in place', async () => {
    mount('&view=activity');
    expect((await tab('回顾')).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(await screen.findByRole('button', { name: /核对渲染测试结果/ }));
    const detail = await screen.findByRole('complementary', { name: '活动记录详情' });
    fireEvent.click(await within(detail).findByRole('button', { name: /^查看证据 1/ }));
    expect(await within(detail).findByText('本地重跑通过')).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: '返回片段' }));
    await within(detail).findByRole('heading', { name: '原始证据' });
    fireEvent.click(await tab('项目'));
    expect((await tab('项目')).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(projects()).toEqual(['task-hostlink']), { timeout: 3000 });
  });

  it('a project opens its goal, progress and sessions; a session opens its summary on the briefing timeline of its day', async () => {
    mount('&view=projects');
    await waitFor(() => expect(projects()).toEqual(['task-hostlink']), { timeout: 3000 });
    const detail = await screen.findByRole('complementary', { name: '项目详情' });
    expect(within(detail).getByText('修复 HostLink 断线重连')).toBeTruthy();
    expect(detail.textContent).toContain('断线后自动恢复会话');
    expect(detail.textContent).toContain('已定位心跳超时');
    expect(await within(detail).findByText(/验证断线恢复/)).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: /在简报中查看/ }));
    const hash = new URLSearchParams(window.location.hash.split('?')[1]);
    expect(window.location.hash).toContain('/overview?');
    expect(hash.get('tab')).toBe('tm');
    expect(hash.get('sum')).toMatch(/^ses-/);
    expect(hash.get('date')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('改目标 patches the goal with the task revision', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      method === 'PATCH' ? { status: 200, body: {} } : read(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount('&view=projects');
    const detail = await screen.findByRole('complementary', { name: '项目详情' }, { timeout: 3000 });
    fireEvent.click(within(detail).getByRole('button', { name: /^修改目标/ }));
    fireEvent.change(within(detail).getByRole('textbox', { name: '目标' }), { target: { value: '断线 3 秒内恢复会话' } });
    fireEvent.click(within(detail).getByRole('button', { name: /^保存/ }));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH')).toEqual([['PATCH', '/memory/tasks/task-hostlink', { expected_revision: expect.any(Number), goal: '断线 3 秒内恢复会话' }]]));
  });

  it('项目 lists every project grouped by status, skips the empty groups and has no status cells', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: 'GET', path: string, body?: unknown) => {
      const r = await read(method, path, body);
      if (!path.startsWith('/memory/tasks?')) return r;
      const { tasks } = r.body as MemoryTasksResponse;
      return { ...r, body: { ...(r.body as object), tasks: [...tasks, { ...tasks[0]!, id: 'task-parked', title: '整理周报模板', status: 'parked' }] } };
    }) as typeof bridge.agentd.request);
    mount('&view=projects');
    await waitFor(() => expect(projects()).toEqual(['task-hostlink', 'task-parked']), { timeout: 3000 });
    expect(within(screen.getByRole('group', { name: '进行中' })).getByText('修复 HostLink 断线重连')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: '搁置' })).getByText('整理周报模板')).toBeTruthy();
    for (const empty of ['完成', '不确定']) expect(screen.queryByRole('group', { name: empty })).toBeNull();
    expect(screen.queryByRole('navigation', { name: '状态' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^搁置/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /整理周报模板/ }));
    expect(within(await screen.findByRole('complementary', { name: '项目详情' })).getByText('整理周报模板')).toBeTruthy();
  });

  it('a search on 项目 filters the projects', async () => {
    mount('&view=projects&q=周报');
    expect(await screen.findByText('无匹配的项目', {}, { timeout: 3000 })).toBeTruthy();
    expect(projects()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    await waitFor(() => expect(projects()).toEqual(['task-hostlink']));
  });

  it('a 404 from /memory/tasks shows the standard error bar on 项目', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: 'GET', path: string, body?: unknown) =>
      path.startsWith('/memory/tasks?') ? { status: 404, body: { error: 'not_found' } } : read(method, path, body)) as typeof bridge.agentd.request);
    mount('&view=projects');
    expect((await tab('项目')).getAttribute('aria-selected')).toBe('true');
    const bar = await screen.findByRole('alert', {}, { timeout: 3000 });
    expect(bar.textContent).toContain('未能读取项目');
    expect(within(bar).getByRole('button', { name: /重试/ })).toBeTruthy();
    expect(screen.queryByText('未接入')).toBeNull();
  });

  it('改目标 sends the revision it started from; a newer one keeps the draft and offers to load it', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    const { task } = (await read('GET', '/memory/tasks/task-hostlink')).body as MemoryTaskResponse;
    // Another window rewrites the goal once 改目标 is open: one revision later.
    let latest = { ...task };
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: 'GET', path: string, body?: unknown) => {
      if (path !== '/memory/tasks/task-hostlink') return read(method, path, body);
      if (method === 'GET') return { status: 200, body: { ...((await read(method, path)).body as object), task: { ...latest } } };
      const b = body as { expected_revision: number; goal: string };
      return b.expected_revision === latest.revision ? { status: 200, body: { ...latest, goal: b.goal, revision: latest.revision + 1 } } : { status: 409, body: { error: 'revision_conflict', task: latest }, error: { code: 'revision_conflict' } };
    }) as typeof bridge.agentd.request);
    const qc = mount('&view=projects');
    const detail = await screen.findByRole('complementary', { name: '项目详情' }, { timeout: 3000 });
    await within(detail).findByText(/验证断线恢复/);
    fireEvent.click(within(detail).getByRole('button', { name: /^修改目标/ }));
    latest = { ...task, goal: '断线后 10 秒内恢复', revision: task.revision + 1 };
    await act(() => qc.invalidateQueries({ queryKey: ['memory', 'task', 'task-hostlink'] }));
    await within(detail).findByText(/已在其他位置更新为/);
    const box = within(detail).getByRole('textbox', { name: '目标' });
    fireEvent.change(box, { target: { value: '断线 5 秒内恢复会话' } });
    fireEvent.click(within(detail).getByRole('button', { name: /^保存/ }));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH')).toEqual([['PATCH', '/memory/tasks/task-hostlink', { expected_revision: task.revision, goal: '断线 5 秒内恢复会话' }]]));
    expect((await screen.findAllByText('未能修改：已在其他位置更新，已重新读取')).length).toBeGreaterThanOrEqual(1);
    expect((within(detail).getByRole('textbox', { name: '目标' }) as HTMLTextAreaElement).value).toBe('断线 5 秒内恢复会话');
    fireEvent.click(within(detail).getByRole('button', { name: '载入最新目标' }));
    expect((within(detail).getByRole('textbox', { name: '目标' }) as HTMLTextAreaElement).value).toBe('断线后 10 秒内恢复');
    fireEvent.click(within(detail).getByRole('button', { name: /^保存/ }));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH').at(-1)?.[2]).toEqual({ expected_revision: task.revision + 1, goal: '断线后 10 秒内恢复' }));
    await waitFor(() => expect(within(detail).queryByRole('textbox', { name: '目标' })).toBeNull());
  });

  it('a memory detail shows its id only in 开发者模式', async () => {
    const id = v31Id('p1');
    setDevMode(false);
    mount(`&view=about&sel=${id}`);
    let detail = await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    expect(detail.textContent).not.toContain(id.slice(0, 6));
    cleanup();
    setDevMode(true);
    mount(`&view=about&sel=${id}`);
    detail = await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    expect(detail.textContent).toContain(id.slice(0, 6));
  });

  it('a project detail names its status as the groups do; the raw status only in 开发者模式', async () => {
    setDevMode(false);
    mount('&view=projects');
    let detail = await screen.findByRole('complementary', { name: '项目详情' }, { timeout: 3000 });
    await within(detail).findByText('进行中');
    expect(detail.textContent).not.toMatch(/Task \/ active/);
    cleanup();
    setDevMode(true);
    mount('&view=projects');
    detail = await screen.findByRole('complementary', { name: '项目详情' }, { timeout: 3000 });
    await within(detail).findByText('Task / active');
  });

  it('has no 管线 tab with 开发者模式 off, and ?view=pipeline opens 档案', async () => {
    setDevMode(false);
    mount('&view=pipeline');
    expect((await tab('档案')).getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-label'))).toEqual(['档案', '项目', '回顾']);
    expect(screen.queryByRole('tablist', { name: '工位' })).toBeNull();
  });

  it('修改 saves over the version it started from; a newer one keeps the draft and offers to load it', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    const spy = vi.spyOn(bridge.agentd, 'request');
    const id = v31Id('p2');
    const qc = mount(`&view=about&sel=${id}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    fireEvent.click(within(detail).getByRole('button', { name: /^修改/ }));
    await read('PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 11 点后不主动提醒' });
    await act(() => qc.invalidateQueries({ queryKey: ['memory', 'facts'] }));
    await within(detail).findByText(/已在其他位置更新为「晚上 11 点后不主动提醒」/);
    const box = within(detail).getByRole('textbox', { name: '编辑此条记忆' });
    fireEvent.change(box, { target: { value: '晚上 9 点后不主动提醒' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH')).toEqual([['PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 9 点后不主动提醒' }]]));
    expect((await screen.findAllByText('未能修改：已在其他位置更新，已重新读取')).length).toBeGreaterThanOrEqual(1);
    expect((within(detail).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('晚上 9 点后不主动提醒');
    fireEvent.click(within(detail).getByRole('button', { name: '载入最新版本' }));
    expect((within(detail).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('晚上 11 点后不主动提醒');
  });

  it('text typed while 修改 saves stays in the editor', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    let reply: ((r: { status: number; body: unknown }) => void) | null = null;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'PATCH' ? new Promise<{ status: number; body: unknown }>((r) => (reply = r)) : read(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount(`&view=about&sel=${v31Id('p1')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    fireEvent.click(within(detail).getByRole('button', { name: /^修改/ }));
    const box = within(detail).getByRole('textbox', { name: '编辑此条记忆' });
    fireEvent.change(box, { target: { value: '回答先给结论' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.change(box, { target: { value: '回答先给结论，再给理由' } });
    await waitFor(() => expect(reply).not.toBeNull());
    const saved = toastSince('已更新记忆，后续对话将按新内容生效');
    await act(async () => reply?.({ status: 200, body: { version: 2 } }));
    await saved();
    expect((within(detail).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('回答先给结论，再给理由');
  });

  it('a rewrite agentd refuses stays in the inbox detail editor', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      method === 'PATCH' ? { status: 400, body: { error: 'invalid_text' } } : read(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount('&view=about');
    const c1 = await screen.findByRole('complementary', { name: '待确认记忆：周报按项目分组，不按日期' }, { timeout: 3000 });
    fireEvent.change(within(c1).getByRole('textbox', { name: '修改内容' }), { target: { value: '周报按项目分组' } });
    fireEvent.click(within(screen.getByRole('group', { name: '待确认操作' })).getByRole('button', { name: '确认并记住' }));
    await screen.findByText(/^未能修改：/);
    const editor = await within(c1).findByRole<HTMLTextAreaElement>('textbox', { name: '修改内容' });
    expect(editor.value).toBe('周报按项目分组');
  });

  it('撤销 after the rejection was already sent says so instead of 撤销了', async () => {
    const bridge = getBridge();
    const spy = vi.spyOn(bridge.agentd, 'request');
    mount('&view=about');
    fireEvent.click(await screen.findByRole('button', { name: /^偏好写代码时减少主动发言/ }, { timeout: 3000 }));
    await screen.findByRole('complementary', { name: '待确认记忆：写代码时减少主动发言' });
    fireEvent.click(within(screen.getByRole('group', { name: '待确认操作' })).getByRole('button', { name: '不记录' }));
    const undo = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(screen.getByRole('button', { name: /^全部(?!确认)/ }));
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && String(p).endsWith('/reject'))).toHaveLength(1));
    fireEvent.click(undo);
    expect(await screen.findByText('操作已提交，无法撤销')).toBeTruthy();
    expect(screen.queryByText('已撤销，条目已恢复至待处理列表')).toBeNull();
  });

  it('?view=pipeline&station= opens 管线 at that station in 开发者模式', async () => {
    setDevMode(true);
    mount('&view=pipeline&station=store');
    expect((await tab('管线')).getAttribute('aria-selected')).toBe('true');
    const line = await screen.findByRole('tablist', { name: '工位' }, { timeout: 3000 });
    expect(within(line).getByRole('tab', { selected: true }).getAttribute('aria-label')).toMatch(/^记忆库：/);
    expect(await screen.findByRole('group', { name: '按来源' }, { timeout: 3000 })).toBeTruthy();
  });

});
