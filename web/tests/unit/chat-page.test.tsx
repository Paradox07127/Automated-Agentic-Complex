import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS } from '../../src/bridge/plugins.generated';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_RUNS } from '../../src/mock/fixtures';
import { C1, T1 } from '../../src/mock/fixtures/ids';
import { WIRE_CONVERSATIONS } from '../../src/mock/fixtures/wire/chat';
import { WIRE_TASK_ROWS } from '../../src/mock/fixtures/wire/work';
import { ChatPage } from '../../src/pages/chat/Page';
import { useBottomPin } from '../../src/pages/chat/useBottomPin';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete window.agenticComplex;
});

async function mount(search = '') {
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

describe('chat page', () => {
  it('keeps one transcript, the topic rows with their last line, and the memory tags (full demo)', async () => {
    const thread = await mount('&demo=full');
    const nav = screen.getByRole('navigation', { name: '话题' });
    const metal = (await within(nav).findByText('Metal 帧率调优')).closest('button')!;
    expect(metal.textContent).toMatch(/^Metal 帧率调优主要耗时在阴影 pass，降一级阴影分辨率后 p95 回到 7\.9 ms。10月27日$/);
    expect(within(metal).queryByRole('img')).toBeNull();
    expect(within(nav).queryByRole('region', { name: '全部台词' })).toBeNull();
    expect(screen.queryByRole('region', { name: '历史记录' })).toBeNull();
    const tag = await within(thread).findByRole('button', { name: /\+ 新增记忆 1 条/ });
    const reply = tag.closest<HTMLElement>('[data-kind="ai"]')!;
    expect(within(reply).getByRole('button', { name: /引用记忆 2 条/ })).toBeTruthy();
  });

  it('a reply’s right-click menu opens its turn in 诊断 › 对话轮次', async () => {
    const thread = await mount('&demo=full');
    const tag = await within(thread).findByRole('button', { name: /\+ 新增记忆 1 条/ });
    fireEvent.contextMenu(tag.closest<HTMLElement>('[data-kind="ai"]')!.querySelector('[data-first]')!.closest('div')!.querySelector('p, div')!, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitem', { name: '在诊断中查看此轮' }));
    expect(window.location.hash).toMatch(/\/diag\?tab=turns&turn=tr7/);
  });

  it('at 900px the task opens as an overlay that Esc closes', async () => {
    stubMatchMedia(new Set(['(max-width: 1099px)', '(max-width: 1000px)']));
    const thread = await mount('&demo=full');
    fireEvent.click(await within(thread).findByRole('button', { name: /^任务 整理本周提交周报/ }));
    expect(await screen.findByRole('dialog', { name: '任务' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '任务' })).toBeNull();
  });

  it('sparse: one conversation, four replies, idle', async () => {
    const thread = await mount('&demo=sparse');
    const nav = screen.getByRole('navigation', { name: '话题' });
    expect(await within(nav).findByText('HostLink 早上')).toBeTruthy();
    await waitFor(() => expect(thread.querySelectorAll('[data-kind="ai"]')).toHaveLength(4));
    expect(screen.getByText('空闲')).toBeTruthy();
  });

  it('error: the failure shows once, in the message area, and the input box stays', async () => {
    const thread = await mount('&state=error');
    expect(await within(thread).findByText(/读取对话失败/)).toBeTruthy();
    expect(within(thread).getByRole('button', { name: /重试/ })).toBeTruthy();
    expect(document.querySelectorAll('[data-stub="ErrBar"]')).toHaveLength(1);
    expect(screen.queryByText(/没读到对话列表/)).toBeNull();
    expect(within(thread).getByRole('textbox')).toBeTruthy();
  });

  it('an open question opens the stream at its card, not at the bottom', async () => {
    const thread = await mount();
    await waitFor(() => expect(thread.querySelectorAll('[data-pending]').length).toBeGreaterThan(0));
    const el = document.createElement('div');
    const card = document.createElement('div');
    card.setAttribute('data-pending', 'true');
    el.append(document.createElement('p'), card);
    let top = 0;
    Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = v) });
    Object.defineProperty(el, 'scrollHeight', { value: 2000 });
    el.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    card.getBoundingClientRect = () => ({ top: 700 }) as DOMRect;
    renderHook(() => useBottomPin({ current: el }, true, []));
    expect(top).toBe(592);
    card.removeAttribute('data-pending');
    renderHook(() => useBottomPin({ current: el }, true, []));
    expect(top).toBe(2000);
  });
});

describe('chat: 停止朗读', () => {
  it('shows 停止朗读 beside 停止 only while she speaks, and it stops her voice', async () => {
    const base = createFakeBridge({ surface: 'main', still: true });
    const subs = new Set<Parameters<typeof base.avatar.onState>[0]>();
    const push = (speaking: boolean) => void base.avatar.state().then((s) => subs.forEach((cb) => cb({ ...s, characterId: null, speaking })));
    const stopSpeech = vi.fn(async () => push(false));
    window.agenticComplex = { ...base, avatar: { ...base.avatar, stopSpeech, onState: (cb) => (subs.add(cb), () => void subs.delete(cb)) } };
    await mount();
    await screen.findByText(/^执行中/);
    expect(screen.queryByRole('button', { name: '停止朗读' })).toBeNull();
    push(true);
    fireEvent.click(await screen.findByRole('button', { name: '停止朗读' }));
    expect(stopSpeech).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('button', { name: '停止朗读' })).toBeNull());
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
  });
});

describe('chat: 停止', () => {
  /** A bridge over the mock routes plus `routes` that records each agentd POST. */
  function recording(routes: MockRoute[] = []) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const base = createFakeBridge({ surface: 'main', still: true, routes });
    const posts: Array<{ path: string; body: unknown }> = [];
    window.agenticComplex = {
      ...base,
      agentd: { ...base.agentd, request: (method, path, body) => (method === 'POST' && posts.push({ path, body }), base.agentd.request(method, path, body)) },
      feed: { subscribe: () => () => {} },
    };
    return posts;
  }
  const idleList: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };
  const stop = async () => {
    await screen.findByText(/^执行中/);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
  };
  const confirm = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止任务' }));

  it('stops a topic whose only run is a background job through the job’s own cancel', async () => {
    const bg = (r: { run_id: string | null }) => (r.run_id === 'run-8d03' ? { ...r, run_id: 'bg-8d03' } : r);
    const job = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T1)!.job_id!;
    const posts = recording([
      { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: WIRE_RUNS.map(bg) } }) },
      { method: 'GET', path: '/agent/tasks', handler: () => ({ status: 200, body: { tasks: WIRE_TASK_ROWS.map(bg), next_cursor: null } }) },
    ]);
    await mount();
    await stop();
    confirm();
    await waitFor(() => expect(posts.map((p) => p.path)).toContain(`/agent/jobs/${job}/cancel`));
    expect(posts.some((p) => p.path.endsWith('/cancel') && p.path.startsWith('/conversations/'))).toBe(false);
  });

  it('with 个人代理 off, stops the line that is being answered by its run', async () => {
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'personal_agent'));
    const posts = recording([{ method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 202, body: { line_id: 'line-x', generation: 2, run_id: 'line-x' } }) }]);
    const thread = await mount();
    fireEvent.change(await within(thread).findByRole('textbox', { name: '消息' }), { target: { value: '在吗' } });
    fireEvent.click(within(thread).getByRole('button', { name: '发送' }));
    await stop();
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(posts.filter((p) => p.path === `/conversations/${C1}/cancel`).map((p) => p.body)).toEqual([{ run_id: 'line-x', generation: 2 }]));
  });

  it('stops the reply being generated at once, without the 停止任务 dialog', async () => {
    const posts = recording([idleList]);
    await mount();
    await stop();
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(posts.filter((p) => p.path === `/conversations/${C1}/cancel`).map((p) => p.body)).toEqual([{ run_id: 'run-8d03', generation: 1 }]));
  });

  it('stops the topic the dialog was opened in, though another one is shown by the time it is confirmed', async () => {
    const bg = (r: { run_id: string | null }) => (r.run_id === 'run-8d03' ? { ...r, run_id: 'bg-8d03' } : r);
    const posts = recording([
      idleList,
      { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: WIRE_RUNS.map(bg) } }) },
      { method: 'GET', path: '/agent/tasks', handler: () => ({ status: 200, body: { tasks: WIRE_TASK_ROWS.map(bg).map((r) => ({ ...r, job_id: null })), next_cursor: null } }) },
    ]);
    await mount();
    await stop();
    fireEvent.click(within(screen.getByRole('navigation', { name: '话题' })).getByText('HostLink 断线排查'));
    await screen.findByText(/超时阈值是 1.5 s/);
    confirm();
    await waitFor(() => expect(posts.filter((p) => p.path.endsWith('/cancel')).map((p) => p.path)).toEqual([`/conversations/${C1}/cancel`]));
  });
});
