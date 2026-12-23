import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { appNow } from '../../src/bridge/clock';
import type { StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { TODAY } from '../../src/mock/fixtures/clock';
import { E5, v31Id } from '../../src/mock/fixtures/ids';
import { fromFact } from '../../src/domain/adapt/context';
import type { WireFact } from '../../src/domain/wire';
import { catOf, howText, plateOf, SORTERS } from '../../src/pages/memory/model';
import { MemoryPage } from '../../src/pages/memory/Page';
import { UNDO_MS } from '../../src/pages/memory/Votes';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';
import { isDisabled } from './dom';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

type Call = [string, string, unknown?];

let calls: Call[] = [];
let emit: ((e: StreamEvent) => void) | null = null;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  delete window.agenticComplex;
  const bridge = getBridge();
  const read = bridge.agentd.request.bind(bridge.agentd);
  calls = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    calls.push([method, path, body]);
    if (method === 'GET') return read(method as 'GET', path);
    const reply = path === '/memory/paused' ? { paused: (body as { paused: boolean }).paused } : { version: 2, deleted: true, facts_deleted: 0 };
    return Promise.resolve({ status: 200, body: reply });
  }) as typeof bridge.agentd.request);
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
    emit = on;
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  emit = null;
  window.location.hash = '';
});

function mount(at = '?still=1', client = createQueryClient()) {
  const search = at.includes('view=') ? at : `${at}&view=about`;
  window.location.hash = `#/memory${search}`;
  const root = createRootRoute({
    component: () => (
      <>
        <MemoryPage />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const rows = () => [...document.querySelectorAll('[data-fact]')].map((r) => r.getAttribute('data-fact'));
const sent = (method: string, prefix: string) => calls.filter(([m, p]) => m === method && p.startsWith(prefix));
/** A category cell of the left column (an inbox row's name can start with a category word too). */
const cell = (label: string) =>
  screen.getAllByRole('button', { name: label === '全部' ? /^全部(?!确认)/ : new RegExp(`^${label}`) }).find((b) => b.getAttribute('data-stub') === 'IndexCell') as HTMLElement;
/** 待确认's inbox rows, in order. */
const asks = () => [...document.querySelectorAll('[data-ask]')].map((r) => r.getAttribute('data-ask'));
const ask = (key: string) => document.querySelector(`[data-ask="${v31Id(key)}"]`) as HTMLElement;
/** The row's own button: it selects the row. */
const askRow = (key: string) => within(ask(key)).getByRole('button');
/** The detail beside the inbox, for the selected row. */
const askDetail = (text: string) => screen.findByRole('complementary', { name: `待确认记忆：${text}` });
/** The keys at the page's foot: 全部确认 for all the rows, 不用记 and 确认并记住 for the selected one. */
const voteBar = () => screen.getByRole('group', { name: '待确认操作' });
/** 自动记录's 开 / 关 switch in the top bar. */
const recSwitch = () => screen.getByRole('radiogroup', { name: '自动记录' });
/** When the memories were last sorted: the hover text of 自动记录's switch. */
const lastRunTip = () => document.querySelector('[role="radiogroup"][aria-label="自动记录"]')?.closest('[title]')?.getAttribute('title') ?? undefined;
/** 待确认 opens by default while it has asks; waits for its rows. */
const openAsks = async () => await waitFor(() => expect(asks()).toHaveLength(3), { timeout: 3000 });
/** Leaves 待确认 for 全部 once the list has loaded. */
const openAll = async () => {
  await screen.findByRole('button', { name: /^档案：/ });
  fireEvent.click(cell('全部'));
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
};

describe('memory › 档案', () => {
  it('新增 opens as the game pop: Esc closes it, 保存 sends the text and the picked category', async () => {
    mount();
    await openAsks();
    await openAll();
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    expect(pop.closest('[data-stub="Pop"]')).not.toBeNull();
    fireEvent.keyDown(pop, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增一条记忆' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const again = await screen.findByRole('dialog', { name: '新增一条记忆' });
    fireEvent.change(within(again).getByRole('textbox', { name: '内容' }), { target: { value: '周五下午不安排会议' } });
    fireEvent.click(within(again).getByRole('radio', { name: '约定' }));
    fireEvent.click(within(again).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(sent('POST', '/memory/facts')).toEqual([['POST', '/memory/facts', expect.objectContaining({ text: '周五下午不安排会议', kind: 'agreement' })]]));
  });

  it('确认并记住 confirms the selected row with its version', async () => {
    mount();
    await openAsks();
    fireEvent.click(askRow('c2'));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '确认并记住' }));
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c2')}/confirm`, { expected_version: 1 }]]));
    expect(await screen.findByText('已记住：写代码时减少主动发言')).toBeTruthy();
  });

  it('确认并记住 after an edit in the mail patches the selected row\'s text instead of confirming it', async () => {
    mount();
    await openAsks();
    fireEvent.click(askRow('c3'));
    const detail = await askDetail('构建习惯用 swift build -c release');
    fireEvent.change(within(detail).getByRole('textbox', { name: '修改内容' }), { target: { value: '发布构建用 swift build -c release' } });
    fireEvent.click(within(voteBar()).getByRole('button', { name: '确认并记住' }));
    // c3 shares its observation with other facts; correcting it keeps them, so nothing asks and no cascade is read or sent.
    await waitFor(() => expect(sent('PATCH', '/memory/facts/')).toEqual([['PATCH', `/memory/facts/${v31Id('c3')}`, { expected_version: 1, text: '发布构建用 swift build -c release' }]]));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent('POST', '/memory/facts/')).toEqual([]);
    expect(sent('GET', `/memory/facts/${v31Id('c3')}/cascade`)).toEqual([]);
  });

  it('不用记 rejects the selected row only after the 4-second undo window; 撤销 keeps the row', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mount();
    await openAsks();
    fireEvent.click(askRow('c2'));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '不记录' }));
    expect(await screen.findByText('已忽略该条，将不再记录')).toBeTruthy();
    expect(sent('POST', '/memory/facts/')).toEqual([]);
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c2')}/reject`, { expected_version: 1 }]]));

    fireEvent.click(askRow('c1'));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '不记录' }));
    const undo = await waitFor(() => screen.getAllByRole('button', { name: '撤销' }).at(-1)!);
    fireEvent.click(undo);
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    expect(sent('POST', `/memory/facts/${v31Id('c1')}`)).toEqual([]);
    expect(isDisabled(askRow('c1'))).toBe(false);
  });

  it('全部确认 confirms each row on its own; key 1 confirms the selected row', async () => {
    mount();
    await openAsks();
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c1')}/confirm`, { expected_version: 1 }]]));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '全部确认' }));
    await waitFor(() => expect([...new Set(sent('POST', '/memory/facts/').map(([, p]) => p))].sort()).toEqual(['c1', 'c2', 'c3'].map((k) => `/memory/facts/${v31Id(k)}/confirm`).sort()));
  });

  it('disconnected with candidates cached: the foot keys are off and key 1 sends nothing', async () => {
    mount('?still=1&demo=disconnected');
    await openAsks();
    for (const name of ['不记录', '全部确认', '确认并记住']) expect(within(voteBar()).getByRole('button', { name }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(voteBar()).getByRole('button', { name: '全部确认' }));
    fireEvent.keyDown(window, { key: '1' });
    await act(async () => {});
    expect(sent('POST', '/memory/facts/')).toEqual([]);
  });

  it('清空记忆 asks on the alarm strip and lists what goes, by category', async () => {
    mount();
    await openAsks();
    await openAll();
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /清空记忆/ }));
    const ask = await screen.findByRole('alertdialog', { name: '清空全部记忆？' });
    expect(within(ask).getByText('删除后无法恢复。')).toBeTruthy();
    const items = [...ask.querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(items.some((s) => /^偏好 \d+ 条$/.test(s))).toBe(true);
    const total = items.reduce((n, s) => n + Number(/(\d+) 条$/.exec(s)?.[1] ?? 0), 0);
    expect(String(total)).toBe(ask.querySelector('b.num')?.textContent);
    const clear = within(ask).getByRole('button', { name: '清空' });
    expect(clear.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(clear);
    await act(async () => {});
    expect(sent('DELETE', '/memory')).toEqual([]);
    fireEvent.change(within(ask).getByRole('textbox', { name: '输入删除确认' }), { target: { value: '删除' } });
    expect(clear.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(clear);
    await waitFor(() => expect(sent('DELETE', '/memory')).toHaveLength(1));
  });

  it('the detail says in one line how often it was used; the uses and the versions open from one row, closed at first', async () => {
    mount(`?still=1&sel=${v31Id('p1')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(detail.textContent).toContain('近 14 天引用 5+ 次');
    expect(within(detail).queryByRole('heading', { name: '调用记录' })).toBeNull();
    expect(within(detail).queryByRole('img', { name: /近 14 天引用/ })).toBeNull();
    expect(within(detail).queryByRole('button', { name: '恢复' })).toBeNull();
    const more = await within(detail).findByRole('button', { name: '使用明细与版本历史' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(within(detail).getByRole('img', { name: /近 14 天引用 \d+ 次/ })).toBeTruthy();
    expect(within(detail).getByRole('region', { name: '版本历史' })).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(sent('PATCH', '/memory/facts/')).toEqual([['PATCH', `/memory/facts/${v31Id('p1')}`, { expected_version: expect.any(Number), text: '回答尽量简短' }]]));
  });

  it('删除 sits in ⋯ and asks on the warning strip first, then sends DELETE with the version', async () => {
    mount(`?still=1&sel=${v31Id('p5')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(within(detail).queryByRole('button', { name: '删除' })).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    expect(sent('DELETE', '/memory/facts/')).toEqual([]);
    const ask = await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(sent('DELETE', '/memory/facts/')).toEqual([['DELETE', `/memory/facts/${v31Id('p5')}?expected_version=1&cascade=`, undefined]]));
  });

  it('删除 of a fact that shares an observation lists what else goes and sends those ids', async () => {
    mount(`?still=1&sel=${v31Id('a3')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    fireEvent.click(within(detail).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const ask = await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    const items = [...ask.querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toContain('写代码时减少主动发言');
    expect(items).toContain('构建习惯用 swift build -c release');
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    const gone = [v31Id('c2'), v31Id('c3')].sort().join(',');
    await waitFor(() => expect(sent('DELETE', '/memory/facts/').map(([, p]) => p)).toEqual([expect.stringMatching(new RegExp(`^/memory/facts/${v31Id('a3')}\\?expected_version=\\d+&cascade=${gone}$`))]));
  });

  it('自动记录 is one 开 / 关 switch: 关 sends PUT /memory/paused once, 开 resumes; 上次整理 is its hover text', async () => {
    mount();
    await openAsks();
    const on = () => within(recSwitch()).getByRole('radio', { name: '开' });
    const off = () => within(recSwitch()).getByRole('radio', { name: '关' });
    expect(on().getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: /暂停记录|恢复记录/ })).toBeNull();
    await waitFor(() => expect(lastRunTip()).toMatch(/^上次整理 (今天|昨天|\d+月\d+日) \d{2}:\d{2}$/));
    // A second press before agentd answers sends nothing more.
    fireEvent.click(off());
    fireEvent.click(off());
    await waitFor(() => expect(off().getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused')).toEqual([['PUT', '/memory/paused', { paused: true }]]);
    fireEvent.click(on());
    await waitFor(() => expect(on().getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused').at(-1)).toEqual(['PUT', '/memory/paused', { paused: false }]);
  });

  it('Delete on a focused row asks to delete that row, not the one selected', async () => {
    mount(`?still=1&sel=${v31Id('p1')}`);
    await screen.findByRole('complementary', { name: '记忆详情' });
    const other = document.querySelector<HTMLElement>(`[data-fact="${v31Id('p2')}"] [role="button"]`)!;
    other.focus();
    fireEvent.keyDown(other, { key: 'Delete' });
    await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    expect(sent('GET', '/memory/facts/').map(([, p]) => p).filter((p) => p.endsWith('/cascade'))).toEqual([`/memory/facts/${v31Id('p2')}/cascade`]);
  });

  it('disconnected with memories cached: the list keys and 管理 write nothing', async () => {
    mount('?still=1&demo=disconnected');
    await openAsks();
    await openAll();
    fireEvent.keyDown(window, { key: 'Delete' });
    await act(async () => {});
    expect(sent('GET', '/memory/facts/').filter(([, p]) => p.endsWith('/cascade'))).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    expect(isDisabled(await screen.findByRole('menuitem', { name: /导出/ }))).toBe(true);
    expect(isDisabled(screen.getByRole('menuitem', { name: /清空记忆/ }))).toBe(true);
  });

  it('disconnected: 自动记录 stays in place, off-limits, and says why', async () => {
    mount('?still=1&demo=disconnected');
    // The cached memories read 开, so only the offline guard keeps 关 from sending.
    await waitFor(() => expect(within(recSwitch()).getByRole('radio', { name: '开' }).getAttribute('aria-checked')).toBe('true'), { timeout: 3000 });
    expect(recSwitch().closest('[title]')?.getAttribute('title')).toBe('后台服务未运行，无法读取或写入记忆；请重启后台服务后恢复。');
    fireEvent.click(within(recSwitch()).getByRole('radio', { name: '关' }));
    await act(async () => {});
    expect(sent('PUT', '/memory/paused')).toEqual([]);
  });

  it('a fact that leaves the list loses its 新 mark, so it does not have one when it is listed again', async () => {
    let hide = false;
    const request = vi.mocked(getBridge().agentd.request);
    const inner = request.getMockImplementation()!;
    request.mockImplementation((async (method: string, path: string, body?: unknown) => {
      const res = (await inner(method as 'GET', path, body)) as { status: number; body: { facts?: { fact_id: string }[] } };
      if (!hide || method !== 'GET' || path.split('?')[0] !== '/memory') return res;
      return { ...res, body: { ...res.body, facts: res.body.facts?.filter((f) => f.fact_id !== v31Id('p2')) } };
    }) as typeof request);
    mount(`?still=1&sel=${v31Id('p1')}`);
    const row = () => document.querySelector(`[data-fact="${v31Id('p2')}"]`);
    await waitFor(() => expect(row()).not.toBeNull());
    const memory = (action: string) => act(() => emit?.({ event: 'memory', id: action, data: JSON.stringify({ action, fact_id: v31Id('p2') }) }));
    memory('added');
    await waitFor(() => expect(within(row() as HTMLElement).queryByRole('img', { name: '新' })).not.toBeNull());
    hide = true;
    memory('deleted');
    await waitFor(() => expect(row()).toBeNull());
    hide = false;
    memory('corrected');
    await waitFor(() => expect(row()).not.toBeNull());
    expect(within(row() as HTMLElement).queryByRole('img', { name: '新' })).toBeNull();
  });

  it('a /feed memory change other than an add re-reads the run a quote came from', async () => {
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    await within(detail).findByText(/以后提交前先跑一遍 swift test。/);
    const runReads = () => sent('GET', '/memory/runs/').length;
    const before = runReads();
    act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'deleted', fact_id: v31Id('p5') }) }));
    await waitFor(() => expect(runReads()).toBeGreaterThan(before));
  });

  it('a /feed memory change other than an add re-reads the 管线 tab’s runs, whose quotes agentd just dropped', async () => {
    setDevMode(true);
    try {
      mount('?still=1&view=pipeline');
      await screen.findByRole('group', { name: '整理记录' }, { timeout: 3000 });
      const listReads = () => sent('GET', '/memory/runs?').length;
      const before = listReads();
      act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'corrected', fact_id: v31Id('p5') }) }));
      await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    } finally {
      setDevMode(false);
    }
  });
});

describe('memory › reads that fail or do not apply', () => {
  type Reply = { status: number; body: unknown; error?: { code: string; detail?: string } };
  /** Rewrites what a GET whose path `match`es answers; the rest goes to the mock agentd as before. */
  function answer(match: (path: string) => boolean, reply: (res: Reply) => Reply) {
    const req = vi.mocked(getBridge().agentd.request);
    const base = req.getMockImplementation()!;
    req.mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'GET' && match(path) ? (base(method as 'GET', path, body) as Promise<Reply>).then(reply) : base(method as 'GET', path, body)) as typeof req);
  }
  const failed: Reply = { status: 500, body: { error: 'internal' }, error: { code: 'internal' } };
  type Wire = { fact_id: string; state: string; evidence: string[] };
  const facts = (edit: (all: Wire[]) => Wire[]) => (r: Reply) => ({ ...r, body: { ...(r.body as object), facts: edit((r.body as { facts: Wire[] }).facts) } });

  it('does not read the projects while a switch they need is off', async () => {
    pluginsOn('light_ai', 'daily_brief', 'coding_sessions');
    mount();
    await openAsks();
    expect(sent('GET', '/memory/tasks')).toEqual([]);
  });

  it('自动记录 is neither 开 nor pressable while the memory could not be read', async () => {
    answer((p) => p === '/memory', () => failed);
    mount();
    await screen.findByText(/^未能读取记忆：/, {}, { timeout: 3000 });
    const on = within(recSwitch()).getByRole('radio', { name: '开' });
    expect(on.getAttribute('aria-checked')).toBe('false');
    expect(isDisabled(on)).toBe(true);
  });

  it('a fact sorted from an episode links to that episode in the brief', async () => {
    const id = v31Id('p5');
    answer((p) => p === '/memory', facts((all) => all.map((f) => (f.fact_id === id ? { ...f, evidence: ['episode:5@2026-12-20', 'agent_run:r1'] } : f))));
    mount(`?still=1&sel=${id}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    fireEvent.click(await within(detail).findByRole('button', { name: /在简报中查看此段/ }, { timeout: 3000 }));
    const q = new URLSearchParams(window.location.hash.slice(window.location.hash.indexOf('?') + 1));
    expect(window.location.hash).toMatch(/^#\/overview/);
    expect(q.get('ep')).toBe('5@2026-12-20');
  });

  it('a fact sorted from an episode while 每日简报 is off still names that episode in its source', async () => {
    pluginsOn('light_ai');
    const id = v31Id('p5');
    answer((p) => p === '/memory', facts((all) => all.map((f) => (f.fact_id === id ? { ...f, evidence: [`episode:${E5}@${TODAY}`, 'agent_run:r1'] } : f))));
    mount(`?still=1&sel=${id}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(await within(detail).findByText(/观察摘要：写周报、跑测试/, {}, { timeout: 3000 })).toBeTruthy();
    expect(sent('GET', `/episodes?date=${TODAY}`)).toHaveLength(1);
  });

  it('with AI 对话 off the archive still lists, exports and clears what is stored, but adds nothing and says no new memories are made', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    mount();
    await openAll();
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement?.closest('[data-fact]')).not.toBeNull();
    const status = screen.getByRole('status', { name: 'AI 对话' });
    expect(within(status).getByText(/不会记录新的记忆/)).toBeTruthy();
    fireEvent.click(within(status).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    const add = screen.getByRole('button', { name: /^新增/ });
    expect(isDisabled(add)).toBe(true);
    expect(document.getElementById(add.getAttribute('aria-describedby') ?? '')?.textContent).toBe('已关闭：请在「功能」开启「AI 对话」');
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    expect(isDisabled(await screen.findByRole('menuitem', { name: /导出全部记忆/ }))).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: /清空记忆/ }));
    const ask = await screen.findByRole('alertdialog', { name: '清空全部记忆？' });
    fireEvent.change(within(ask).getByRole('textbox', { name: '输入删除确认' }), { target: { value: '删除' } });
    fireEvent.click(within(ask).getByRole('button', { name: '清空' }));
    await waitFor(() => expect(sent('DELETE', '/memory')).toHaveLength(1));
  });

  it('with AI 对话 off Enter edits the selected memory and Delete deletes it, as the detail’s 修改 and 删除 do', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    mount(`?still=1&sel=${v31Id('p5')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(within(detail).getByRole('textbox', { name: '编辑此条记忆' })).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'Delete' });
    const ask = await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(sent('DELETE', '/memory/facts/')).toEqual([['DELETE', `/memory/facts/${v31Id('p5')}?expected_version=1&cascade=`, undefined]]));
  });

  it('with AI 对话 off 待确认 still confirms a candidate: agentd takes it whatever the switch', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    mount();
    await openAsks();
    fireEvent.click(askRow('c2'));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '确认并记住' }));
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c2')}/confirm`, { expected_version: 1 }]]));
  });

  it('with AI 对话 off a memory learnt in a chat names that chat as its source and says why its line is not shown, without reading the run agentd refuses', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    answer((p) => p.startsWith('/memory/runs/'), () => ({ status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off' } }));
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(await within(detail).findByText('AI 对话已关闭，暂时无法显示对话原文；在「功能」中开启后即可查看', {}, { timeout: 3000 })).toBeTruthy();
    expect(within(detail).queryByText('未能读取出处信息')).toBeNull();
    expect(sent('GET', '/memory/runs/')).toEqual([]);
  });

  it('with AI 对话 off a paused 自动记录 still shows 关 in the top bar, and 开 resumes it', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    answer((p) => p === '/memory', (r) => ({ ...r, body: { ...(r.body as object), paused: true } }));
    mount();
    const on = () => within(recSwitch()).getByRole('radio', { name: '开' });
    await waitFor(() => expect(within(recSwitch()).getByRole('radio', { name: '关' }).getAttribute('aria-checked')).toBe('true'), { timeout: 3000 });
    fireEvent.click(on());
    await waitFor(() => expect(on().getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused')).toEqual([['PUT', '/memory/paused', { paused: false }]]);
  });

  it('memories that arrive for confirmation do not take over 全部 while a memory is being edited', async () => {
    let withAsks = false;
    answer((p) => p === '/memory', facts((all) => (withAsks ? all : all.filter((f) => f.state !== 'candidate'))));
    mount();
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 3000 });
    fireEvent.click(document.querySelector<HTMLElement>(`[data-fact="${v31Id('p1')}"] [role="button"]`)!);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    fireEvent.click(within(detail).getByRole('button', { name: /^修改/ }));
    fireEvent.change(within(detail).getByRole('textbox', { name: '编辑此条记忆' }), { target: { value: '回答先给结论' } });
    withAsks = true;
    act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'extracted' }) }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^等你确认/ }).length).toBeGreaterThan(0));
    expect(asks()).toEqual([]);
    expect((within(screen.getByRole('complementary', { name: '记忆详情' })).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('回答先给结论');
  });

  it('memories sorted for confirmation while the page was closed open 待确认, though the cached read had none', async () => {
    let withAsks = false;
    answer((p) => p === '/memory', facts((all) => (withAsks ? all : all.filter((f) => f.state !== 'candidate'))));
    const client = createQueryClient();
    mount('?still=1', client);
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 3000 });
    cleanup();
    withAsks = true;
    mount('?still=1', client);
    await openAsks();
  });

  it('a consolidation that found nothing new still counts as 上次整理', async () => {
    const at = Math.floor(appNow() / 1000) - 3 * 86400;
    answer((p) => p.startsWith('/memory/runs?'), (r) => ({ ...r, body: { ...(r.body as object), runs: [{ run_id: 'r1', started_at: at, finished_at: at, state: 'no_new_knowledge', prompt_version: 'memory_extract-v2' }] } }));
    mount();
    await openAsks();
    await waitFor(() => expect(lastRunTip()).toMatch(/^上次整理 \d+月\d+日 \d{2}:\d{2}$/));
  });

  it('上次整理 still shows after more chat turns than one read of the runs holds', async () => {
    const at = Math.floor(appNow() / 1000) - 3 * 86400;
    const chats = Array.from({ length: 12 }, (_, i) => ({ run_id: `c${i}`, started_at: at + 60 + i, finished_at: at + 60 + i, state: 'completed', prompt_version: 'conversation-v2' }));
    const extract = { run_id: 'r1', started_at: at, finished_at: at, state: 'committed', prompt_version: 'memory_extract-v2' };
    // agentd's newest-first list, cut to `limit` after the `kinds` filter.
    const req = vi.mocked(getBridge().agentd.request);
    const base = req.getMockImplementation()!;
    req.mockImplementation(((method: string, path: string, body?: unknown) => {
      if (method !== 'GET' || !path.startsWith('/memory/runs?')) return base(method as 'GET', path, body);
      const q = new URLSearchParams(path.split('?')[1]);
      const kinds = q.get('kinds')?.split(',');
      const runs = [...chats].reverse().concat(extract).filter((x) => !kinds || kinds.some((k) => x.prompt_version.startsWith(k)));
      return Promise.resolve({ status: 200, body: { runs: runs.slice(0, Number(q.get('limit'))), paused: null } });
    }) as typeof req);
    mount();
    await openAsks();
    await waitFor(() => expect(lastRunTip()).toMatch(/^上次整理 \d+月\d+日 \d{2}:\d{2}$/));
  });

  it('a quote cleared before its 48 hours says why, not that it expired', async () => {
    answer((p) => p.startsWith('/memory/runs/'), (r) => ({ ...r, body: { ...(r.body as object), detail: null, redacted_reason: 'memory_changed' } }));
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    await within(detail).findByText('原文已清理（关联记忆已更正或删除），这条记忆本身不受影响', {}, { timeout: 3000 });
    expect(within(detail).queryByText(/48 小时/)).toBeNull();
  });

  it('a quote cleared with the chat history says so', async () => {
    answer((p) => p.startsWith('/memory/runs/'), (r) => ({ ...r, body: { ...(r.body as object), detail: null, redacted_reason: 'history_cleared' } }));
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    await within(detail).findByText('原文已清理（聊天记录已清除），这条记忆本身不受影响', {}, { timeout: 3000 });
  });

  it('a quote cleared for a reason the page does not word says it was cleared, not that none was saved', async () => {
    answer((p) => p.startsWith('/memory/runs/'), (r) => ({ ...r, body: { ...(r.body as object), detail: null, redacted_reason: 'observations_deleted' } }));
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    await within(detail).findByText('原文已清理，这条记忆本身不受影响', {}, { timeout: 3000 });
  });

  it('a failed read of the runs does not say the memories were never sorted', async () => {
    answer((p) => p.startsWith('/memory/runs?'), () => failed);
    mount();
    await openAsks();
    await waitFor(() => expect(lastRunTip()).toMatch(/^未能读取上次整理时间/));
  });

  it('a failed read of the versions says so under 使用明细与版本历史 instead of looking like no history', async () => {
    answer((p) => p.endsWith('/versions'), () => failed);
    mount(`?still=1&sel=${v31Id('p1')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    fireEvent.click(await within(detail).findByRole('button', { name: '使用明细与版本历史' }));
    expect(await within(detail).findByText(/^未能读取版本历史：/)).toBeTruthy();
  });

  it('上次整理 days ago names its day', async () => {
    const at = Math.floor(appNow() / 1000) - 3 * 86400;
    answer((p) => p.startsWith('/memory/runs?'), (r) => ({ ...r, body: { ...(r.body as object), runs: (r.body as { runs: object[] }).runs.map((x) => ({ ...x, started_at: at, finished_at: at })) } }));
    mount();
    await openAsks();
    await waitFor(() => expect(lastRunTip()).toMatch(/^上次整理 \d+月\d+日 \d{2}:\d{2}$/));
  });

  it('with only memories waiting for confirmation, 导出 is off: agentd exports confirmed ones only', async () => {
    answer((p) => p === '/memory', facts((all) => all.filter((f) => f.state === 'candidate')));
    mount();
    await openAsks();
    fireEvent.click(cell('全部'));
    fireEvent.click(await screen.findByRole('button', { name: /^管理/ }));
    expect(isDisabled(await screen.findByRole('menuitem', { name: /导出/ }))).toBe(true);
    expect(screen.getByRole('menuitem', { name: /清空记忆/ })).toBeTruthy();
  });

  it('with only the name and birthday left, 清空记忆 is not offered: it keeps those two', async () => {
    answer((p) => p === '/memory', facts((all) => all.slice(0, 2).map((f, i) => ({ ...f, state: 'active', kind: i === 0 ? 'name' : 'birthday' }))));
    mount();
    await screen.findByRole('button', { name: /^档案：/ }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    expect(isDisabled(await screen.findByRole('menuitem', { name: /导出/ }))).toBe(false);
    expect(screen.queryByRole('menuitem', { name: /清空记忆/ })).toBeNull();
  });
});

describe('memory › demos', () => {
  it('error: one banner with 重试, no rows', async () => {
    mount('?still=1&state=error');
    expect(await screen.findByText(/未能读取记忆：记忆库正在被另一个进程写入/)).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(rows()).toEqual([]);
  });

  it('usage_cap: 因用量上限暂停 stands in for 上次整理 and points to 设置 › AI 引擎 › 用量上限', async () => {
    mount('?still=1&demo=usage_cap');
    const status = await screen.findByRole('status', { name: '因用量上限暂停' }, { timeout: 3000 });
    expect(status.getAttribute('title')).toContain('设置 › AI 引擎 › 用量上限');
    expect(lastRunTip()).toBeUndefined();
  });
});

it('keeps project facts outside personal profile without discarding their evidence', () => {
  expect(catOf({kind:'fact',text:'测试：通过'})).toBe('other');
  expect(catOf({kind:'fact',text:'时区：上海'})).toBe('about');
  expect(catOf({kind:'experience',text:'改过 HostLink 后断线'})).toBe('exp');
  expect(plateOf([])).toEqual({ name: null });
});

it('files a Japanese 标签：值 fact under 关于你 like its Chinese and English forms', () => {
  expect(catOf({ kind: 'fact', text: 'タイムゾーン：東京' })).toBe('about');
  expect(catOf({ kind: 'fact', text: '職業：エンジニア' })).toBe('about');
});

it('says a memory with no chat or observation behind it was entered by hand, not said in a chat or inferred', () => {
  expect(howText({ source: 'asserted_by_user', evidence: [] })).toBe('由手动添加，并非来自对话或观察');
  expect(howText({ source: 'asserted_by_user', evidence: ['agent_run:r1'] })).toBe('由您在对话中直接陈述');
  expect(howText({ source: 'confirmed_by_user', evidence: [] })).toBe('由您亲自填写或修改');
  expect(howText({ source: 'confirmed_by_user', evidence: ['episode:5@2026-12-20', 'agent_run:r1'] })).toBe('来自屏幕观察，经您确认保留');
});

it('最常调用 ranks by every use agentd counted, not by the five it keeps', () => {
  const wire = (fact_id: string, use_count: number, uses: number): WireFact => ({
    fact_id, version: 1, owner: null, kind: 'preference', text: fact_id, source: 'asserted_by_user', state: 'active', evidence: [], recorded_at: 1, occurred_at: null,
    last_used_at: 100, score: 0, locked: false, quiet: false, stale: false, uses_today: 0, use_count, last_injected_at: null, last_mentioned_at: null,
    recent_uses: Array.from({ length: uses }, (_, i) => ({ line_id: `${fact_id}-${i}`, at: 100 - i, mode: 'injected' as const })),
  });
  const facts = [fromFact(wire('six', 6, 5), 0), fromFact(wire('forty', 40, 5), 0)];
  expect(facts.sort(SORTERS.used).map((f) => f.id)).toEqual(['forty', 'six']);
});
