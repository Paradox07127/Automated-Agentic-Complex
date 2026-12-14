// Memory page › 档案: the nameplate and category cells, 待确认's vote cards, the list and the detail column (a drawer when narrow),
// read from the fake bridge's prototype set; writes are answered here so the mock module keeps its rows for the next case.
// 记忆概况 and 最近变化 moved to the 管线 page (pipeline-page).
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { added14, catOf, plateOf } from '../../src/pages/memory/model';
import { readMemory } from '../../src/data/memory';
import { MemoryPage } from '../../src/pages/memory/Page';
import { Plate } from '../../src/pages/memory/Index';
import { UNDO_MS } from '../../src/pages/memory/Votes';
import { NOW } from '../../src/mock/fixtures';
import { ToastHost } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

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

function mount(at = '?still=1') {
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
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const rows = () => [...document.querySelectorAll('[data-fact]')].map((r) => r.getAttribute('data-fact'));
const row = (key: string) => document.querySelector(`[data-fact="${v31Id(key)}"] [role="button"]`) as HTMLElement;
const sent = (method: string, prefix: string) => calls.filter(([m, p]) => m === method && p.startsWith(prefix));
const cell = (label: string) => screen.getByRole('button', { name: label === '全部' ? /^全部(?!确认)/ : new RegExp(`^${label}`) });
const cards = () => screen.queryAllByRole('region', { name: /^待处理记忆：/ });
const card = (text: string) => screen.findByRole('region', { name: `待处理记忆：${text}` });
/** The ⓘ beside 记录 that says when the memories were last sorted. */
const lastRunTip = () => screen.queryAllByRole('tooltip', { hidden: true }).find((el) => /^上次整理|^尚未整理/.test(el.textContent ?? ''));
/** 待确认 opens by default while it has asks; waits for its cards. */
const openAsks = async () => await waitFor(() => expect(cards()).toHaveLength(3), { timeout: 3000 });
/** Leaves 待确认 for 全部 once the list has loaded. */
const openAll = async () => {
  await screen.findByRole('button', { name: /^档案：/ });
  fireEvent.click(cell('全部'));
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
};

describe('memory › 档案', () => {
  it('opens on 待确认 with one vote card per candidate; the plate and the cells count the rest', async () => {
    mount();
    await openAsks();
    expect(cell('待处理').getAttribute('aria-pressed')).toBe('true');
    // The plate holds only the name; the birthday and the place stay in the 档案 rows.
    const plate = screen.getByRole('button', { name: '档案：小林' });
    expect(plate.textContent).toContain('小林');
    expect(plate.textContent).not.toContain('3月2日');
    expect(plate.textContent).not.toContain('上海');
    for (const [label, n] of [['待处理', 3], ['全部', 18], ['偏好', 6], ['约定', 4], ['经历', 4], ['其他线索', 1]] as const) expect(cell(label).textContent).toBe(`${label}${n}`);
    for (const c of cards()) expect(within(within(c).getByRole('group', { name: '确认操作' })).getAllByRole('button').map((b) => b.textContent?.replace(/\d$/, ''))).toEqual(['确认并记住', '修改后记住', '不用记']);
    // Each card's 确认并记住 is the primary key; 全部确认 at the head is a white capsule, and the count shows only on the 待处理 cell.
    for (const c of cards()) expect(within(c).getByRole('button', { name: '确认并记住' }).getAttribute('data-variant')).toBe('primary');
    expect(screen.getByRole('button', { name: '全部确认' }).getAttribute('data-variant')).toBe('ghost');
    expect(screen.getByRole('region', { name: '待处理' }).textContent).not.toMatch(/\d+ 条/);
    expect(rows()).toEqual([]);
    // The head names the group and the explanation is behind its ⓘ.
    const asks = screen.getByRole('region', { name: '待处理' });
    expect(within(asks).getByRole('heading', { name: '待处理' })).toBeTruthy();
    expect(within(asks).getByRole('tooltip', { hidden: true }).textContent).toContain('在 3 个不同日期均稳定观察到后将自动转入正式记忆');
  });

  it('a card says how and when she came by it; its fold opens on the chat line or the episode she saw', async () => {
    mount();
    const chat = await card('周报按项目分组，不按日期');
    expect(chat.textContent).toContain('今天 14:22');
    const chatFold = within(chat).getByRole('button', { name: '来源出处' });
    expect(chatFold.getAttribute('aria-expanded')).toBe('false');
    expect(within(chat).queryByRole('button', { name: /查看对话原文/ })).toBeNull();
    fireEvent.click(chatFold);
    await waitFor(() => expect(chat.textContent).toContain('「按项目分组，不要按日期。」'));
    expect(within(chat).getByRole('button', { name: /查看对话原文/ })).toBeTruthy();
    const seen = await card('写代码时减少主动发言');
    fireEvent.click(within(seen).getByRole('button', { name: '来源出处' }));
    await waitFor(() => expect(seen.textContent).toMatch(/观察摘要：/));
    expect(within(seen).getByRole('button', { name: /在简报中查看此段/ })).toBeTruthy();
  });

  it('对，记住 confirms with the row version; 差不多，我来改 patches the new text', async () => {
    mount();
    fireEvent.click(within(await card('周报按项目分组，不按日期')).getByRole('button', { name: '确认并记住' }));
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c1')}/confirm`, { expected_version: 1 }]]));
    expect(await screen.findByText('已记住：周报按项目分组，不按日期')).toBeTruthy();
    const c3 = await card('构建习惯用 swift build -c release');
    fireEvent.click(within(c3).getByRole('button', { name: '修改后记住' }));
    fireEvent.change(within(c3).getByRole('textbox', { name: '修改内容' }), { target: { value: '发布构建用 swift build -c release' } });
    fireEvent.click(within(c3).getByRole('button', { name: /保存并记住/ }));
    // c3 shares its observation with other facts; correcting it keeps them, so nothing asks and no cascade is read or sent.
    await waitFor(() => expect(sent('PATCH', '/memory/facts/')).toEqual([['PATCH', `/memory/facts/${v31Id('c3')}`, { expected_version: 1, text: '发布构建用 swift build -c release' }]]));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent('GET', `/memory/facts/${v31Id('c3')}/cascade`)).toEqual([]);
  });

  it('不是这样 rejects only after the 4-second undo window; 撤销 keeps the card', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mount();
    fireEvent.click(within(await card('写代码时减少主动发言')).getByRole('button', { name: '不用记' }));
    expect(await screen.findByText('已忽略该条，将不再记录')).toBeTruthy();
    expect(sent('POST', '/memory/facts/')).toEqual([]);
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c2')}/reject`, { expected_version: 1 }]]));

    const c1 = await card('周报按项目分组，不按日期');
    fireEvent.click(within(c1).getByRole('button', { name: '不用记' }));
    const undo = await waitFor(() => screen.getAllByRole('button', { name: '撤销' }).at(-1)!);
    fireEvent.click(undo);
    act(() => void vi.advanceTimersByTime(UNDO_MS));
    expect(sent('POST', `/memory/facts/${v31Id('c1')}`)).toEqual([]);
    expect(within(c1).getByRole('button', { name: '确认并记住' })).toBeTruthy();
  });

  it('剩下 N 条全部记住 confirms each card on its own; key 1 confirms the first open card', async () => {
    mount();
    await openAsks();
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '全部确认' }));
    await waitFor(() => expect([...new Set(sent('POST', '/memory/facts/').map(([, p]) => p))].sort()).toEqual(['c1', 'c2', 'c3'].map((k) => `/memory/facts/${v31Id(k)}/confirm`).sort()));
  });

  it('全部 lists the facts in five groups; the detail column shows the first row', async () => {
    mount();
    await openAll();
    expect(rows()).toHaveLength(18);
    for (const g of ['档案', '偏好', '约定', '经历', '其他线索']) expect(screen.getByRole('group', { name: g })).toBeTruthy();
    const detail = screen.getByRole('complementary', { name: '这条记忆' });
    expect(within(detail).getByRole('region', { name: '来源出处' })).toBeTruthy();
    expect(document.querySelector('[data-fact] [role="button"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(within(document.querySelector(`[data-fact="${v31Id('a2')}"]`)!).getByText('30 天没用到')).toBeTruthy();
  });

  it('?src= lands as a search for that source, and 清除搜索 brings the rest back', async () => {
    mount('?still=1&src=observed');
    await openAll();
    expect(rows().sort()).toEqual(['a3', 'p4', 'x1'].map(v31Id).sort());
    expect((screen.getByRole('textbox', { name: '搜索记忆' }) as HTMLInputElement).value).toBe('观察所得');
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(rows()).toHaveLength(18);
  });

  it('search drops the groups; another sort lists one run of rows', async () => {
    mount('?still=1&q=周报');
    await openAll();
    expect(rows().sort()).toEqual(['g1', 'x3'].map(v31Id).sort());
    expect(screen.getByRole('textbox', { name: '搜索记忆' }).getAttribute('maxlength')).toBe('500');
    expect(screen.getByRole('button', { name: /^新增/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    fireEvent.click(screen.getByRole('button', { name: '排序' }));
    fireEvent.click(screen.getByRole('option', { name: '最久未用' }));
    expect(screen.queryByRole('group', { name: '偏好' })).toBeNull();
    expect(rows()).toHaveLength(18);
  });

  it('the detail says in one line how often it was used; the uses and the versions open from one row, closed at first', async () => {
    mount(`?still=1&sel=${v31Id('p1')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
    expect(detail.textContent).toContain('近 14 天用到 5+ 次');
    expect(within(detail).queryByRole('heading', { name: '调用记录' })).toBeNull();
    expect(within(detail).queryByRole('img', { name: /近 14 天用到/ })).toBeNull();
    expect(within(detail).queryByRole('button', { name: '恢复' })).toBeNull();
    const more = await within(detail).findByRole('button', { name: '使用明细与版本历史' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(within(detail).getByRole('img', { name: /近 14 天用到 \d+ 次/ })).toBeTruthy();
    expect(within(detail).getByRole('region', { name: '版本历史' })).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(sent('PATCH', '/memory/facts/')).toEqual([['PATCH', `/memory/facts/${v31Id('p1')}`, { expected_version: expect.any(Number), text: '回答尽量简短' }]]));
  });

  it('a chat-sourced fact quotes the line it was read from', async () => {
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
    expect(await within(detail).findByText(/以后提交前先跑一遍 swift test。/)).toBeTruthy();
    expect(within(detail).getByRole('button', { name: /查看对话原文/ })).toBeTruthy();
    expect(within(detail).getByText('由您在对话中直接陈述')).toBeTruthy();
  });

  it('an observed fact names what she saw', async () => {
    mount(`?still=1&sel=${v31Id('a3')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
    expect(await within(detail).findByText(/观察摘要：/)).toBeTruthy();
    expect(within(detail).getByRole('button', { name: /在简报中查看此段/ })).toBeTruthy();
  });

  it('删除 sits in ⋯ and asks on the warning strip first, then sends DELETE with the version', async () => {
    mount(`?still=1&sel=${v31Id('p5')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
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
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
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

  it('Enter on a focused row opens that row for editing', async () => {
    mount();
    await openAll();
    const r = row('p1');
    r.focus();
    fireEvent.keyDown(r, { key: 'Enter' });
    const detail = screen.getByRole('complementary', { name: '这条记忆' });
    expect((within(detail).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('回答先给结论，再给细节');
  });

  it('修改 edits in the detail column; Enter saves with the row version', async () => {
    mount(`?still=1&sel=${v31Id('p2')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
    fireEvent.click(within(detail).getByRole('button', { name: /^修改/ }));
    const input = within(detail).getByRole('textbox', { name: '编辑此条记忆' });
    fireEvent.change(input, { target: { value: '晚上 11 点后不主动提醒' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sent('PATCH', '/memory/facts/')).toEqual([['PATCH', `/memory/facts/${v31Id('p2')}`, { expected_version: 1, text: '晚上 11 点后不主动提醒' }]]));
  });

  it('below 1200 px a row opens the detail as a drawer, and Esc closes it', async () => {
    stubMatchMedia(new Set(['(max-width: 1199px)']));
    mount();
    await openAll();
    expect(screen.queryByRole('complementary', { name: '这条记忆' })).toBeNull();
    fireEvent.click(row('p1'));
    const drawer = await screen.findByRole('dialog', { name: '这条记忆' });
    expect(within(drawer).getByText('回答先给结论，再给细节')).toBeTruthy();
    expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '这条记忆' })).toBeNull());
  });

  it('记录 is one switch: off sends PUT /memory/paused once, on again resumes; 上次整理 sits behind its ⓘ', async () => {
    mount();
    await openAsks();
    const sw = screen.getByRole('switch', { name: '记录' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: /暂停记录|恢复记录/ })).toBeNull();
    await waitFor(() => expect(lastRunTip()?.textContent).toMatch(/^上次整理 \d{2}:\d{2}$/));
    // A second press before agentd answers sends nothing more.
    fireEvent.click(sw);
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    expect(sent('PUT', '/memory/paused')).toEqual([['PUT', '/memory/paused', { paused: true }]]);
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused').at(-1)).toEqual(['PUT', '/memory/paused', { paused: false }]);
  });

  it('disconnected: 记录 stays in place, off-limits, and says why', async () => {
    mount('?still=1&demo=disconnected');
    const sw = await screen.findByRole('switch', { name: '记录' }, { timeout: 3000 });
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(sw);
    expect(sent('PUT', '/memory/paused')).toEqual([]);
  });

  it('a /feed memory event re-reads the facts', async () => {
    mount();
    await openAsks();
    const reads = sent('GET', '/memory').filter(([, p]) => p === '/memory').length;
    act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'added', fact_id: 'f0live', text: '测试日志只看失败的几行' }) }));
    await waitFor(() => expect(sent('GET', '/memory').filter(([, p]) => p === '/memory').length).toBeGreaterThan(reads));
  });

  it('a /feed memory change other than an add re-reads the run a quote came from', async () => {
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '这条记忆' });
    await within(detail).findByText(/以后提交前先跑一遍 swift test。/);
    const runReads = () => sent('GET', '/memory/runs/').length;
    const before = runReads();
    act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'deleted', fact_id: v31Id('p5') }) }));
    await waitFor(() => expect(runReads()).toBeGreaterThan(before));
  });

  it('⌘F focuses the search box', async () => {
    mount();
    await openAll();
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '搜索记忆' }));
  });
});

describe('memory › demos', () => {
  it('sparse: no asks, so it opens on 全部 without a 待确认 cell', async () => {
    mount('?still=1&demo=sparse');
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 3000 });
    expect(cell('全部').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /^待处理/ })).toBeNull();
    expect(cards()).toEqual([]);
  });

  it('empty: one line with 去对话, and 新增 still opens the add card', async () => {
    mount('?still=1&state=empty');
    expect(await screen.findByText('尚未记录您的相关信息')).toBeTruthy();
    expect(screen.getByRole('button', { name: /前往对话/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '档案' }).textContent).toContain('尚未记录您的称呼');
    expect(screen.getByRole('button', { name: '档案' }).textContent).not.toContain('在对话中提及一次即可自动记录');
    expect(screen.queryByRole('textbox', { name: '搜索记忆' })).toBeNull();
    expect(screen.queryByRole('button', { name: '排序' })).toBeNull();
    expect(document.body.textContent).not.toContain('暂无');
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    expect(await screen.findByRole('dialog', { name: '新增一条记忆' })).toBeTruthy();
  });

  it('empty 回顾: one line with the reason and one action', async () => {
    mount('?still=1&state=empty&view=activity');
    const review = await screen.findByRole('region', { name: '回顾' });
    expect(await within(review).findByText('尚未整理出工作片段')).toBeTruthy();
    expect(review.textContent).not.toContain('可切换到原始观察');
    expect(within(review).getByRole('button', { name: '打开隐私设置' })).toBeTruthy();
  });

  it('error: one banner with 重试, no rows', async () => {
    mount('?still=1&state=error');
    expect(await screen.findByText(/未能读取记忆：记忆库正在被另一个进程写入/)).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(rows()).toEqual([]);
  });

  it('paused: the 记录 switch is off', async () => {
    mount('?still=1&demo=paused');
    await openAsks();
    expect(screen.getByRole('switch', { name: '记录' }).getAttribute('aria-checked')).toBe('false');
  });

  it('usage_cap: 因用量上限暂停 stands in for 上次整理 and points to 设置 › AI 引擎 › 用量上限', async () => {
    mount('?still=1&demo=usage_cap');
    const status = await screen.findByRole('status', { name: '因用量上限暂停' }, { timeout: 3000 });
    expect(status.getAttribute('title')).toContain('设置 › AI 引擎 › 用量上限');
    expect(lastRunTip()).toBeUndefined();
  });

  it('a /feed memory paused event re-reads the last consolidation', async () => {
    mount();
    await waitFor(() => expect(lastRunTip()).toBeTruthy());
    const reads = () => sent('GET', '/memory/runs?').length;
    const before = reads();
    act(() => emit?.({ event: 'memory', id: '9', data: JSON.stringify({ action: 'paused' }) }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('usage_cap: the last consolidation is read again at local midnight, when the daily caps reset', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 10, 23, 59, 0));
    mount('?still=1&demo=usage_cap');
    await screen.findByTitle(/设置 › AI 引擎 › 用量上限/, undefined, { timeout: 3000 });
    const reads = () => sent('GET', '/memory/runs?').length;
    const before = reads();
    act(() => vi.advanceTimersByTime(59_000));
    expect(reads()).toBe(before);
    act(() => vi.advanceTimersByTime(1_000));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('no usage_cap: the ⓘ says 上次整理 and nothing says 因用量上限暂停', async () => {
    mount();
    await waitFor(() => expect(lastRunTip()).toBeTruthy());
    expect(document.body.textContent).not.toContain('因用量上限暂停');
  });
});

describe('memory › model', () => {
  it('counts 14-day additions from recorded_at, skipping candidates', async () => {
    window.location.hash = '#/memory';
    const { facts } = await readMemory(NOW);
    const added = added14(facts, NOW);
    expect(added).toHaveLength(14);
    expect(added[13]).toBe(4);
  });

  it('the plate keeps how to record a name while there are memories but no name', () => {
    render(<Plate plate={{ name: null }} hint selected={false} onClick={() => {}} />);
    expect(screen.getByRole('button').textContent).toContain('在对话中提及一次即可自动记录');
  });
});

it('keeps project facts outside personal profile without discarding their evidence', () => {
  expect(catOf({kind:'fact',text:'测试：通过'})).toBe('other');
  expect(catOf({kind:'fact',text:'时区：上海'})).toBe('about');
  expect(catOf({kind:'experience',text:'改过 HostLink 后断线'})).toBe('exp');
  expect(plateOf([])).toEqual({ name: null });
});
