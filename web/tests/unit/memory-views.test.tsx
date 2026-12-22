import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { MemoryTaskResponse } from '../../src/bridge/agentd-routes.generated';
import type { StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { MemoryPage } from '../../src/pages/memory/Page';
import { setDevMode } from '../../src/shell/devMode';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';
import { isDisabled } from './dom';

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
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH')).toEqual([['PATCH', '/memory/tasks/task-hostlink', { expected_revision: task.revision, goal: '断线 5 秒内恢复会话' }, undefined]]));
    expect((await screen.findAllByText('未能修改：已在其他位置更新，已重新读取')).length).toBeGreaterThanOrEqual(1);
    expect((within(detail).getByRole('textbox', { name: '目标' }) as HTMLTextAreaElement).value).toBe('断线 5 秒内恢复会话');
    fireEvent.click(within(detail).getByRole('button', { name: '载入最新目标' }));
    expect((within(detail).getByRole('textbox', { name: '目标' }) as HTMLTextAreaElement).value).toBe('断线后 10 秒内恢复');
    fireEvent.click(within(detail).getByRole('button', { name: /^保存/ }));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH').at(-1)?.[2]).toEqual({ expected_revision: task.revision + 1, goal: '断线后 10 秒内恢复' }));
    await waitFor(() => expect(within(detail).queryByRole('textbox', { name: '目标' })).toBeNull());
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
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'PATCH')).toEqual([['PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 9 点后不主动提醒' }, undefined]]));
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

  it('a save that returns after Enter opened another memory for editing leaves that editor open', async () => {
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
    await waitFor(() => expect(reply).not.toBeNull());
    const other = document.querySelector<HTMLElement>(`[data-fact="${v31Id('p2')}"] [role="button"]`)!;
    other.focus();
    fireEvent.keyDown(other, { key: 'Enter' });
    const next = await waitFor(() => within(screen.getByRole('complementary', { name: '记忆详情' })).getByRole('textbox', { name: '编辑此条记忆' }));
    fireEvent.change(next, { target: { value: '晚上 9 点后不主动提醒' } });
    await act(async () => reply?.({ status: 200, body: { version: 2 } }));
    expect((within(screen.getByRole('complementary', { name: '记忆详情' })).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('晚上 9 点后不主动提醒');
  });

  it('恢复 shows that the old version is being restored until agentd answers', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    let reply: ((r: { status: number; body: unknown }) => void) | null = null;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'PATCH' ? new Promise<{ status: number; body: unknown }>((r) => (reply = r)) : read(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount(`&view=about&sel=${v31Id('p1')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    fireEvent.click(await within(detail).findByRole('button', { name: '使用明细与版本历史' }));
    fireEvent.click(await within(detail).findByRole('button', { name: '恢复' }));
    await waitFor(() => expect(reply).not.toBeNull());
    expect(within(detail).getByText('恢复中…')).toBeTruthy();
    expect(within(detail).queryByRole('button', { name: '恢复' })).toBeNull();
    await act(async () => reply?.({ status: 200, body: { version: 2 } }));
    expect(within(detail).queryByText('恢复中…')).toBeNull();
  });

  it('新增 keeps what is typed while it saves: the fields hold still, and a pop opened again stays open', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    let reply: ((r: { status: number; body: unknown }) => void) | null = null;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'POST' && path === '/memory/facts' ? new Promise<{ status: number; body: unknown }>((r) => (reply = r)) : read(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount(`&view=about&sel=${v31Id('p1')}`);
    await screen.findByRole('complementary', { name: '记忆详情' }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    fireEvent.change(within(pop).getByRole('textbox', { name: '内容' }), { target: { value: '周五下午不安排会议' } });
    fireEvent.click(within(pop).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(reply).not.toBeNull());
    expect(isDisabled(within(pop).getByRole('textbox', { name: '内容' }))).toBe(true);
    fireEvent.click(within(pop).getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const again = await screen.findByRole('dialog', { name: '新增一条记忆' });
    fireEvent.change(within(again).getByRole('textbox', { name: '内容' }), { target: { value: '周一上午先看邮件' } });
    await act(async () => reply?.({ status: 201, body: { fact_id: 'f-new' } }));
    expect((within(screen.getByRole('dialog', { name: '新增一条记忆' })).getByRole('textbox', { name: '内容' }) as HTMLTextAreaElement).value).toBe('周一上午先看邮件');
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
});

describe('记忆页 › 回顾 reads', () => {
  const WORK = `work-${'a'.repeat(32)}`;
  const SHOT = `obs-${'b'.repeat(32)}`;
  const at = Math.floor(Date.parse('2026-12-20T10:00:00') / 1000);
  const workItem = { id: WORK, at, origin: 'work_event', metadata: { title: '修复构建' }, excerpt: '' };
  const event = JSON.stringify({ summary: '构建修好了', evidence: [{ observation_id: SHOT, image: true }] });
  type Reply = { status: number; body: unknown; error?: { code: string } };
  /** Serves `/observation/sources*` from `routes` (path prefix → reply), the rest from the mock agentd; returns the paths read. */
  function serve(routes: Array<[string, () => Reply]>) {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    const paths: string[] = [];
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body?: unknown) => {
      if (!path.startsWith('/observation/sources')) return read(method, path, body);
      paths.push(path);
      const hit = routes.find(([prefix]) => path.startsWith(prefix));
      return Promise.resolve(hit ? hit[1]() : { status: 404, body: { error: 'not_found' }, error: { code: 'not_found' } });
    }) as typeof bridge.agentd.request);
    return paths;
  }
  const detail = () => screen.findByRole('complementary', { name: '活动记录详情' }, { timeout: 3000 });

  it('a JPEG screenshot behind a piece of evidence opens as a JPEG', async () => {
    serve([
      [`/observation/sources/${SHOT}/image`, () => ({ status: 200, body: { content: [{ mimeType: 'image/jpeg', data: '/9j/AAAA' }] } })],
      [`/observation/sources/${WORK}`, () => ({ status: 200, body: { text: event, next_offset: null } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [workItem], next_cursor: null } })],
    ]);
    mount('&view=activity');
    const box = await detail();
    fireEvent.click(await within(box).findByRole('button', { name: /^查看证据 1/ }));
    const img = (await within(box).findByRole('img', {}, { timeout: 3000 })) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/AAAA');
  });

  it('a screen keyframe record opens its screenshot and is named as one', async () => {
    const paths = serve([
      [`/observation/sources/${SHOT}/image`, () => ({ status: 200, body: { content: [{ mimeType: 'image/jpeg', data: '/9j/AAAA' }] } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [{ id: SHOT, at, origin: 'screen_keyframe', metadata: {}, excerpt: '' }], next_cursor: null } })],
    ]);
    mount('&view=activity');
    const box = await detail();
    expect(await within(box).findByRole('img', {}, { timeout: 3000 })).toBeTruthy();
    expect(paths).toContain(`/observation/sources/${SHOT}/image`);
    expect(within(box).getAllByText('屏幕截图').length).toBeGreaterThan(0);
  });

  it('an expired source says so in the detail and offers no retry', async () => {
    serve([
      [`/observation/sources/${WORK}`, () => ({ status: 200, body: { error: { code: 'source_unavailable' } } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [workItem], next_cursor: null } })],
    ]);
    mount('&view=activity');
    const box = await detail();
    expect(await within(box).findByText('该来源已过期、已被排除或无读取权限', {}, { timeout: 3000 })).toBeTruthy();
    expect(within(box).queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('a source that fails on a re-read no longer shows its old text under the error', async () => {
    let gone = false;
    const raw = { id: SHOT, at, origin: 'browser', metadata: { title: '构建日志' }, excerpt: '旧的原文' };
    serve([
      [`/observation/sources/${SHOT}`, () => ({ status: 200, body: gone ? { error: { code: 'source_unavailable' } } : { text: '旧的原文', next_offset: null } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [raw], next_cursor: null } })],
    ]);
    const qc = mount('&view=activity');
    const box = await detail();
    await within(box).findByText('旧的原文', { selector: 'pre' }, { timeout: 3000 });
    gone = true;
    await act(() => qc.invalidateQueries({ queryKey: ['memory', 'activity'] }));
    await within(box).findByText('该来源已过期、已被排除或无读取权限');
    expect(within(box).queryByText('旧的原文', { selector: 'pre' })).toBeNull();
  });

  it('a failed 加载更早记录 keeps the records already shown and says it failed below them', async () => {
    serve([
      [`/observation/sources/${WORK}`, () => ({ status: 200, body: { text: event, next_offset: null } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [workItem], next_cursor: 'c2' } })],
    ]);
    const bridge = getBridge();
    const served = vi.mocked(bridge.agentd.request).getMockImplementation()!;
    vi.mocked(bridge.agentd.request).mockImplementation(((method: 'GET', path: string, body?: unknown) =>
      path.includes('cursor=c2') ? Promise.resolve({ status: 500, body: { error: 'internal' }, error: { code: 'internal' } }) : served(method, path, body)) as typeof bridge.agentd.request);
    mount('&view=activity');
    fireEvent.click(await screen.findByRole('button', { name: '加载更早记录' }, { timeout: 3000 }));
    expect(await screen.findByText(/^未能读取记录：/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /修复构建/ })).toBeTruthy();
  });

  it('a failed 刷新 of an empty list says it failed instead of claiming nothing was sorted', async () => {
    let down = false;
    serve([['/observation/sources?', () => (down ? { status: 500, body: { error: 'internal' }, error: { code: 'internal' } } : { status: 200, body: { items: [], next_cursor: null } })]]);
    mount('&view=activity');
    await screen.findByText('尚未整理出工作片段', {}, { timeout: 3000 });
    down = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/^未能读取记录：/)).toBeTruthy();
    expect(screen.queryByText('尚未整理出工作片段')).toBeNull();
  });

  it('a finished screen analysis re-reads the list, not the screenshot open in the detail', async () => {
    const paths = serve([
      [`/observation/sources/${SHOT}/image`, () => ({ status: 200, body: { content: [{ mimeType: 'image/png', data: 'iVBORw0K' }] } })],
      [`/observation/sources/${WORK}`, () => ({ status: 200, body: { text: event, next_offset: null } })],
      ['/observation/sources?', () => ({ status: 200, body: { items: [workItem], next_cursor: null } })],
    ]);
    const feeds: Array<(e: StreamEvent) => void> = [];
    vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((on) => {
      feeds.push(on);
      return () => {};
    });
    mount('&view=activity');
    const box = await detail();
    fireEvent.click(await within(box).findByRole('button', { name: /^查看证据 1/ }));
    await within(box).findByRole('img', {}, { timeout: 3000 });
    const lists = () => paths.filter((p) => p.startsWith('/observation/sources?')).length;
    const before = lists();
    act(() => feeds.forEach((on) => on({ event: 'observation', data: JSON.stringify({ analysis_id: 'a1' }) } as StreamEvent)));
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    expect(paths.filter((p) => p.endsWith('/image'))).toHaveLength(1);
  });
});
