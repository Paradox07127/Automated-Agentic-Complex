import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { StreamEvent } from '../../src/bridge/protocol';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { MemoryPage } from '../../src/pages/memory/Page';
import { UNDO_MS } from '../../src/pages/memory/Votes';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';

type Reply = { status: number; body: unknown; error?: { code: string } };
type Request = (method: string, path: string, body?: unknown) => Promise<Reply>;

let calls: Array<[string, string, unknown?]> = [];
let feeds: Array<(e: StreamEvent) => void> = [];
/** Answers a request in place of the mock agentd; undefined lets a read through and accepts a write. */
let answer: (method: string, path: string, body?: unknown) => Reply | Promise<Reply | undefined> | undefined;
let read: Request;

beforeEach(() => {
  pluginsOn();
  Element.prototype.scrollIntoView = vi.fn();
  const bridge = getBridge();
  read = bridge.agentd.request.bind(bridge.agentd) as Request;
  calls = [];
  feeds = [];
  answer = () => undefined;
  vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) => {
    calls.push(body === undefined ? [method, path] : [method, path, body]);
    return (await answer(method, path, body)) ?? (method === 'GET' ? read(method, path) : { status: 200, body: { version: 2, facts_deleted: 2, ...(body as object) } });
  }) as typeof bridge.agentd.request);
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
    feeds.push(on);
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount(query = '', view = 'about') {
  const at = `?still=1&view=${view}${query}`;
  window.location.hash = `#/memory${at}`;
  const root = createRootRoute({
    component: () => (
      <>
        <MemoryPage />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/${at}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, client };
}

const T = { timeout: 3000 };
const writes = () => calls.filter(([m]) => m !== 'GET');
const detail = () => screen.findByRole('complementary', { name: '记忆详情' }, T);
const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '编辑此条记忆' });
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const factRow = (key: string) => document.querySelector<HTMLElement>(`[data-fact="${v31Id(key)}"] [role="button"]`)!;
const asks = () => document.querySelectorAll('[data-ask]');
const voteKey = (name: string) => within(screen.getByRole('group', { name: '待确认操作' })).getByRole('button', { name });
const memoryEvent = (action: string, fact_id?: string) => act(() => feeds.forEach((on) => on({ event: 'memory', id: action, data: JSON.stringify({ action, fact_id }) })));
async function openClear() {
  await waitFor(() => expect(document.querySelector('[data-fact]')).not.toBeNull(), T);
  fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /清空记忆/ }));
  return screen.findByRole('alertdialog');
}
/** Holds the next write of `method` until the returned function answers it. */
function hold(method: string) {
  let reply: ((r: Reply) => void) | undefined;
  answer = (m) => (m === method ? new Promise((r) => (reply = r)) : undefined);
  return async () => {
    await waitFor(() => expect(reply).toBeDefined());
    await act(async () => reply!({ status: 200, body: { version: 2 } }));
  };
}

describe('待确认', () => {
  it('全部确认 leaves an edited sentence alone; key 1 keeps it as edited', async () => {
    mount();
    await waitFor(() => expect(asks()).toHaveLength(3), T);
    type(screen.getByRole('textbox', { name: '修改内容' }), '周报按客户分组');
    fireEvent.click(voteKey('全部确认'));
    await waitFor(() => expect(writes()).toEqual(['c2', 'c3'].map((k) => ['POST', `/memory/facts/${v31Id(k)}/confirm`, { expected_version: 1 }])));
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(writes().at(-1)).toEqual(['PATCH', `/memory/facts/${v31Id('c1')}`, { expected_version: 1, text: '周报按客户分组' }]));
  });

  it('不记录 rejects only after the undo window; 撤销 keeps the row', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mount();
    await waitFor(() => expect(asks()).toHaveLength(3), T);
    fireEvent.click(voteKey('不记录'));
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    expect(writes()).toEqual([]);
    expect(asks()).toHaveLength(3);
    const c1 = document.querySelector<HTMLElement>(`[data-ask="${v31Id('c1')}"]`)!;
    fireEvent.click(within(c1).getByRole('button'));
    fireEvent.click(voteKey('不记录'));
    expect(writes()).toEqual([]);
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    await waitFor(() => expect(writes()).toEqual([['POST', `/memory/facts/${v31Id('c1')}/reject`, { expected_version: 1 }]]));
  });

  it('不记录 still counts when the page is left within the undo window', async () => {
    mount();
    await waitFor(() => expect(asks()).toHaveLength(3), T);
    fireEvent.click(voteKey('不记录'));
    expect(writes()).toEqual([]);
    cleanup();
    expect(writes()).toEqual([['POST', `/memory/facts/${v31Id('c1')}/reject`, { expected_version: 1 }]]);
  });

  it('不记录 is sent when the user leaves the tab; 撤销 after that says so instead of 已撤销', async () => {
    mount();
    await waitFor(() => expect(asks()).toHaveLength(3), T);
    fireEvent.click(voteKey('不记录'));
    const undo = await screen.findByRole('button', { name: '撤销' });
    fireEvent.click(screen.getByRole('button', { name: /^全部(?!确认)/ }));
    await waitFor(() => expect(writes().filter(([, p]) => p.endsWith('/reject'))).toHaveLength(1));
    fireEvent.click(undo);
    expect(await screen.findByText('操作已提交，无法撤销')).toBeTruthy();
    expect(screen.queryByText('已撤销，条目已恢复至待处理列表')).toBeNull();
  });
});

describe('出处', () => {
  it('a line read from the chat goes once AI 对话 is off', async () => {
    mount(`&sel=${v31Id('p1')}`);
    await waitFor(async () => expect((await detail()).textContent).toContain('先说结论，细节放后面'), T);
    act(() => setPlugins({ [pluginKey('light_ai')]: false }));
    await waitFor(async () => expect((await detail()).textContent).toContain('AI 对话已关闭'));
    expect((await detail()).textContent).not.toContain('先说结论，细节放后面');
  });
});

describe('删除 and 清空', () => {
  it('Delete asks about the focused row, not the selected one; the card lists what goes with it and the delete names those', async () => {
    mount(`&sel=${v31Id('p1')}`);
    await detail();
    factRow('a3').focus();
    fireEvent.keyDown(factRow('a3'), { key: 'Delete' });
    const ask = await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    const items = [...ask.querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toEqual(expect.arrayContaining(['写代码时减少主动发言', '构建习惯用 swift build -c release']));
    expect(writes()).toEqual([]);
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    const gone = [v31Id('c2'), v31Id('c3')].sort().join(',');
    await waitFor(() => expect(writes()).toEqual([['DELETE', expect.stringMatching(new RegExp(`^/memory/facts/${v31Id('a3')}\\?expected_version=\\d+&cascade=${gone}$`))]]));
  });

  it.each([
    [`&sel=${v31Id('p1')}`, '/memory?scope=facts'],
    ['&owner=si', '/memory?scope=character_facts&character=si'],
  ])('清空 at %s waits for the typed word and clears that scope only', async (query, path) => {
    mount(query);
    const ask = await openClear();
    const clear = within(ask).getByRole('button', { name: '清空' });
    fireEvent.click(clear);
    expect(writes()).toEqual([]);
    type(within(ask).getByRole('textbox', { name: '输入删除确认' }), '删除');
    fireEvent.click(clear);
    await waitFor(() => expect(writes()).toEqual([['DELETE', path]]));
  });

  it('an open 清空 closes when the address drops the character, so it cannot clear everyone', async () => {
    const { router } = mount('&owner=si');
    type(within(await openClear()).getByRole('textbox', { name: '输入删除确认' }), '删除');
    await act(async () => router.history.push('/?still=1&view=about'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(writes()).toEqual([]);
  });
});

describe('what is private', () => {
  it('自动记录 关 stops the recording', async () => {
    mount();
    const off = () => within(screen.getByRole('radiogroup', { name: '自动记录' })).getByRole('radio', { name: '关' });
    await waitFor(() => expect(asks()).toHaveLength(3), T);
    fireEvent.click(off());
    fireEvent.click(off());
    await waitFor(() => expect(off().getAttribute('aria-checked')).toBe('true'));
    expect(writes()).toEqual([['PUT', '/memory/paused', { paused: true }]]);
  });

  it('自动记录 that could not be read shows neither 开 nor 关 and cannot be pressed', async () => {
    answer = (_m, path) => (path === '/memory' ? { status: 500, body: null, error: { code: 'internal' } } : undefined);
    mount();
    await screen.findByText(/^未能读取记忆：/, {}, T);
    const options = within(screen.getByRole('radiogroup', { name: '自动记录' })).getAllByRole('radio');
    expect(options.map((o) => o.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    options.forEach((o) => fireEvent.click(o));
    expect(writes()).toEqual([]);
  });

  it('锁定 and 不再提及 each turn on their own mark', async () => {
    const id = v31Id('g1');
    mount(`&sel=${id}`);
    const pick = async (name: string) => {
      fireEvent.click(within(await detail()).getByRole('button', { name: '更多' }));
      fireEvent.click(await screen.findByRole('menuitem', { name }));
    };
    await pick('锁定');
    await waitFor(() => expect(writes()).toEqual([['PUT', `/memory/facts/${id}/locked`, { locked: true }]]));
    await pick('不再提及');
    await waitFor(() => expect(writes().at(-1)).toEqual(['PUT', `/memory/facts/${id}/quiet`, { quiet: true }]));
  });

  it('with AI 对话 off no chat run is read for the line a memory came from', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    mount(`&sel=${v31Id('g2')}`);
    await within(await detail()).findByText(/^AI 对话已关闭/);
    expect(calls.filter(([, path]) => path.startsWith('/memory/runs/'))).toEqual([]);
  });

  it.each(['a reset', 'an access change'])('回顾: %s takes the records off the page, and the one that was open does not open again', async (how) => {
    const item = (n: string) => ({ id: `obs-${n.repeat(32)}`, at: 1_797_746_400, origin: 'browser', metadata: { title: `记录${n}` }, excerpt: '' });
    let list: Promise<Reply> = Promise.resolve({ status: 200, body: { items: [item('a'), item('b')], next_cursor: null } });
    answer = (_m, path) =>
      path.startsWith('/observation/sources?') ? list : path.startsWith('/observation/sources/') ? { status: 200, body: { text: `原文${path[25]}`, next_offset: null } } : undefined;
    const changes: Array<(c: { ids: string[] }) => void> = [];
    vi.spyOn(getBridge().settings, 'onChange').mockImplementation((on) => (changes.push(on as (typeof changes)[number]), () => {}));
    const { client } = mount('&view=activity');
    resetOnAccessChange(client, getBridge().settings.onChange);
    await act(async () => fireEvent.click(await screen.findByRole('tab', { name: /^回顾/ })));
    fireEvent.click(await screen.findByText('记录b', {}, T));
    await screen.findByText('原文b');
    const old = await list;
    let read!: (r: Reply) => void;
    list = new Promise((r) => (read = r));
    act(() => (how === 'a reset' ? feeds.forEach((on) => on({ event: 'reset', id: '1', data: '{}' })) : changes.forEach((on) => on({ ids: ['web'] }))));
    await waitFor(() => expect(screen.queryByText(/^(记录|原文)/)).toBeNull());
    await act(async () => read(old));
    await screen.findByText('原文a');
  });

  it('a character’s own memories are shown, exported and added under her name', async () => {
    const save = vi.spyOn(getBridge().files, 'saveAgentdExport').mockResolvedValue(true);
    mount('&owner=si');
    await waitFor(() => expect([...document.querySelectorAll('[data-fact]')].map((r) => r.getAttribute('data-fact')).sort()).toEqual([v31Id('o1'), v31Id('o2')]), T);
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '导出 祀 的记忆' }));
    expect(save.mock.calls[0]![0].path).toBe('/memory/export?owner=character%3Asi');
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    type(within(pop).getByRole('textbox', { name: '内容' }), '只喝热水');
    fireEvent.click(within(pop).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(writes()).toEqual([['POST', '/memory/facts', { text: '只喝热水', kind: 'preference', owner: 'character:si' }]]));
  });

  it('新增 takes a name while none is kept, and no second one', async () => {
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^新增/ }));
      return within(await screen.findByRole('dialog', { name: '新增一条记忆' }));
    };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^全部(?!确认)/ }, T));
    expect((await open()).queryByText('称呼')).toBeNull();
    cleanup();
    answer = (_m, path) =>
      path === '/memory' ? read('GET', path).then((r) => ({ ...r, body: { ...(r.body as object), facts: (r.body as { facts: Array<{ kind: string }> }).facts.filter((f) => f.kind !== 'name') } })) : undefined;
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^全部(?!确认)/ }, T));
    const pop = await open();
    expect(pop.queryByText('生日')).toBeNull();
    fireEvent.click(pop.getByText('称呼'));
    type(pop.getByPlaceholderText('小林'), '阿远');
    fireEvent.click(pop.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(writes()).toEqual([['POST', '/memory/facts', { text: '阿远', kind: 'name' }]]));
  });

  it('a deleted memory re-reads the chat line on show, which agentd redacts with it', async () => {
    mount(`&sel=${v31Id('g2')}`);
    await within(await detail()).findByText(/以后提交前先跑一遍 swift test。/);
    answer = (_m, path) => (path.startsWith('/memory/runs/') ? read('GET', path).then((r) => ({ ...r, body: { ...(r.body as object), detail: null, redacted_reason: 'memory_changed' } })) : undefined);
    memoryEvent('deleted', v31Id('p5'));
    await waitFor(() => expect(screen.queryByText(/以后提交前先跑一遍 swift test。/)).toBeNull());
  });

  it('回顾: her guess of the activity and of the task and the context she keeps are put right without 开发者模式', async () => {
    setDevMode(false);
    answer = (_m, path) => (path.startsWith('/observation/sources?') ? { status: 200, body: { items: [], next_cursor: null } } : undefined);
    mount('', 'activity');
    fireEvent.click(await screen.findByRole('button', { name: '更正' }, T));
    fireEvent.click(await screen.findByRole('menuitem', { name: '参加会议' }));
    await waitFor(() => expect(writes()).toEqual([['PUT', '/context/activity', { activity: 'meeting', minutes: 60 }]]));
    fireEvent.click(await screen.findByRole('button', { name: '否认' }));
    await waitFor(() => expect(writes().at(-1)![1]).toMatch(/^\/task-understanding\/[^/]+\/correct$/));
    expect(writes().at(-1)![2]).toMatchObject({ action: 'reject' });
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    await waitFor(() => expect(writes().slice(2).length).toBeGreaterThan(0));
    expect(writes().slice(2).every(([m, path]) => m === 'DELETE' && path.startsWith('/context/items/'))).toBe(true);
  });

  it('?view=pipeline opens the first tab', async () => {
    mount('', 'pipeline');
    expect((await screen.findByRole('tab', { name: /^档案/ })).getAttribute('aria-selected')).toBe('true');
  });

  it('回顾: a source agentd no longer lets the page read takes its text off the screen', async () => {
    const id = `obs-${'b'.repeat(32)}`;
    let gone = false;
    answer = (_m, path) => {
      if (path.startsWith('/observation/sources?')) return { status: 200, body: { items: [{ id, at: 1_797_746_400, origin: 'browser', metadata: { title: '构建日志' }, excerpt: '' }], next_cursor: null } };
      if (path.startsWith(`/observation/sources/${id}`)) return { status: 200, body: gone ? { error: { code: 'source_unavailable' } } : { text: '旧的原文', next_offset: null } };
      return undefined;
    };
    const { client } = mount('&view=activity');
    await act(async () => fireEvent.click(await screen.findByRole('tab', { name: /^回顾/ })));
    await screen.findByText('旧的原文', {}, T);
    gone = true;
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'activity'] }));
    await screen.findByText('该来源已过期、已被排除或无读取权限');
    expect(screen.queryByText('旧的原文')).toBeNull();
  });
});

describe('an edit is not lost', () => {
  it('修改 does not write over a newer version, and keeps the draft', async () => {
    const id = v31Id('p2');
    const { client } = mount(`&sel=${id}`);
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    await read('PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 11 点后不主动提醒' });
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'facts'] }));
    await screen.findByText(/已在其他位置更新为「晚上 11 点后不主动提醒」/);
    answer = (m, path, body) => (m === 'PATCH' ? read(m, path, body) : undefined);
    type(editor(), '晚上 9 点后不主动提醒');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await screen.findByText('未能修改：已在其他位置更新，已重新读取');
    expect(writes()).toEqual([['PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 9 点后不主动提醒' }]]);
    expect(editor().value).toBe('晚上 9 点后不主动提醒');
  });

  it('修改目标 does not write over a newer revision, and keeps the draft', async () => {
    const path = '/memory/tasks/task-hostlink';
    let latest: { revision: number; goal: string } | null = null;
    answer = async (m, p) => {
      if (p !== path) return undefined;
      if (m === 'PATCH') return { status: 409, body: { error: 'revision_conflict' }, error: { code: 'revision_conflict' } };
      const r = await read('GET', path);
      const body = r.body as { task: { revision: number; goal: string } };
      latest ??= body.task;
      return { ...r, body: { ...body, task: { ...body.task, ...latest } } };
    };
    const { client } = mount();
    fireEvent.click(await screen.findByRole('tab', { name: /^项目/ }, T));
    await screen.findByText(/验证断线恢复/, {}, T);
    fireEvent.click(screen.getByRole('button', { name: /^修改目标/ }));
    const { revision } = latest!;
    latest = { revision: revision + 1, goal: '断线后 10 秒内恢复' };
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'task'] }));
    await screen.findByText(/已在其他位置更新为/);
    type(screen.getByRole('textbox', { name: '目标' }), '断线 5 秒内恢复会话');
    fireEvent.click(screen.getByRole('button', { name: /^保存/ }));
    await waitFor(() => expect(writes()).toEqual([['PATCH', path, { expected_revision: revision, goal: '断线 5 秒内恢复会话' }]]));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '目标' }).value).toBe('断线 5 秒内恢复会话');
  });

  it('text typed while 修改 saves stays, in the same memory or in another opened meanwhile', async () => {
    mount(`&sel=${v31Id('p1')}`);
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    let answered = hold('PATCH');
    type(editor(), '回答先给结论');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    type(editor(), '回答先给结论，再给理由');
    await answered();
    expect(editor().value).toBe('回答先给结论，再给理由');
    answered = hold('PATCH');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    fireEvent.keyDown(factRow('p2'), { key: 'Enter' });
    type(editor(), '晚上 9 点后不主动提醒');
    await answered();
    expect(editor().value).toBe('晚上 9 点后不主动提醒');
  });

  it('memories that arrive for confirmation do not take over a memory being edited', async () => {
    let withAsks = false;
    answer = (m, path) =>
      m === 'GET' && path === '/memory'
        ? read(m, path).then((r) => {
            const body = r.body as { facts: Array<{ state: string }> };
            return { ...r, body: { ...body, facts: body.facts.filter((f) => withAsks || f.state !== 'candidate') } };
          })
        : undefined;
    mount();
    await waitFor(() => expect(factRow('p1')).not.toBeNull(), T);
    fireEvent.click(factRow('p1'));
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    type(editor(), '回答先给结论');
    withAsks = true;
    memoryEvent('extracted');
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^等你确认/ }).length).toBeGreaterThan(0));
    expect(editor().value).toBe('回答先给结论');
  });
});
