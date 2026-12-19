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
import { dayKey } from '../../src/domain';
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
  it('opens on 待确认 as the mailbox: a row per candidate, the first one open beside the list, 确认并记住 the one yellow key', async () => {
    mount();
    await openAsks();
    expect(cell('等你确认').getAttribute('aria-pressed')).toBe('true');
    // The plate holds only the name; the birthday and the place stay in the 档案 rows.
    const plate = screen.getByRole('button', { name: '档案：小林' });
    expect(plate.textContent).toContain('小林');
    expect(plate.textContent).not.toContain('3月2日');
    expect(plate.textContent).not.toContain('上海');
    for (const [label, n] of [['等你确认', 3], ['全部', 18], ['偏好', 6], ['约定', 4], ['经历', 4], ['其他线索', 1]] as const) expect(cell(label).textContent).toBe(`${label}${n}`);
    expect(asks()).toEqual(['c1', 'c2', 'c3'].map(v31Id));
    expect(rows()).toEqual([]);
    // A row: its short kind, the sentence, where and when it came from; the first row is selected. Nothing else to press on it.
    expect(askRow('c1').textContent).toBe('约定周报按项目分组，不按日期从今天 14:22 的对话里推断');
    expect(askRow('c1').getAttribute('aria-pressed')).toBe('true');
    expect(askRow('c2').getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(askRow('c3').textContent).toBe('线索构建习惯用 swift build -c release从今天 11:00–11:45 的观察里看到'));
    // The selected row's mail: the sentence, what confirming it does, where it was read, the sentence to edit.
    const detail = await askDetail('周报按项目分组，不按日期');
    expect(detail.querySelector('header')?.textContent).toBe('周报按项目分组，不按日期约定今天 14:22');
    expect(detail.textContent).toContain('角色打算记住这一条。确认后，角色以后会照这条约定做。');
    expect((within(detail).getByRole('textbox', { name: '修改内容' }) as HTMLTextAreaElement).value).toBe('周报按项目分组，不按日期');
    await waitFor(() => expect(detail.textContent).toContain('角色是从这里知道的你在对话里说：「按项目分组，不要按日期。」'));
    // Three keys at the foot, not three per row; 确认并记住 is the page's only primary key; 2 of the 3 were first seen today.
    expect(within(voteBar()).getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['全部确认', '不记录', '确认并记住']);
    expect([...document.querySelectorAll('[data-variant="primary"]')].map((b) => b.textContent?.trim())).toEqual(['确认并记住']);
    expect(voteBar().textContent).toContain('3 条里有 2 条是新的');
    // The top bar's path names where the page is.
    expect(screen.getByRole('region', { name: '等你确认' })).toBeTruthy();
  });

  it('a candidate recorded today carries the NEW badge; one from an earlier day does not', async () => {
    const bridge = getBridge();
    const inner = vi.mocked(bridge.agentd.request).getMockImplementation()!;
    vi.mocked(bridge.agentd.request).mockImplementation((async (method: string, path: string, body?: unknown) => {
      const r = (await inner(method as 'GET', path, body)) as { status: number; body: { facts?: Array<{ fact_id: string; recorded_at: number }> } };
      if (method !== 'GET' || path !== '/memory' || !r.body.facts) return r;
      // agentd's recorded_at is in seconds.
      const facts = r.body.facts.map((f) => (f.fact_id === v31Id('c3') ? { ...f, recorded_at: f.recorded_at - 2 * 86_400 } : f));
      return { ...r, body: { ...r.body, facts } };
    }) as typeof bridge.agentd.request);
    mount();
    await openAsks();
    const badge = (k: string) => ask(k).querySelector('[data-new]');
    expect(badge('c1')).not.toBeNull();
    expect(badge('c2')).not.toBeNull();
    expect(badge('c3')).toBeNull();
  });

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

  it('a row opens its mail; an observed one names what the character saw', async () => {
    mount();
    await openAsks();
    fireEvent.click(askRow('c2'));
    expect(askRow('c2').getAttribute('aria-pressed')).toBe('true');
    const seen = await askDetail('写代码时减少主动发言');
    await waitFor(() => expect(seen.textContent).toMatch(/角色在今天 11:00–11:45「.+」时看到的。/));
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
    expect((askRow('c1') as HTMLButtonElement).disabled).toBe(false);
  });

  it('全部确认 confirms each row on its own; key 1 confirms the selected row', async () => {
    mount();
    await openAsks();
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(sent('POST', '/memory/facts/')).toEqual([['POST', `/memory/facts/${v31Id('c1')}/confirm`, { expected_version: 1 }]]));
    fireEvent.click(within(voteBar()).getByRole('button', { name: '全部确认' }));
    await waitFor(() => expect([...new Set(sent('POST', '/memory/facts/').map(([, p]) => p))].sort()).toEqual(['c1', 'c2', 'c3'].map((k) => `/memory/facts/${v31Id(k)}/confirm`).sort()));
  });

  it('?sel= naming a candidate opens 待确认 on that candidate', async () => {
    mount(`?still=1&sel=${v31Id('c2')}`);
    await openAsks();
    expect(askRow('c2').getAttribute('aria-pressed')).toBe('true');
    expect(await askDetail('写代码时减少主动发言')).toBeTruthy();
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
    fireEvent.click(within(ask).getByRole('button', { name: '清空' }));
    expect(sent('DELETE', '/memory')).toEqual([]);
  });

  it('全部 lists the facts in five groups; the detail column shows the first row', async () => {
    mount();
    await openAll();
    expect(rows()).toHaveLength(18);
    for (const g of ['档案', '偏好', '约定', '经历', '其他线索']) expect(screen.getByRole('group', { name: g })).toBeTruthy();
    const detail = screen.getByRole('complementary', { name: '记忆详情' });
    expect(within(detail).getByRole('region', { name: '来源出处' })).toBeTruthy();
    expect(document.querySelector('[data-fact] [role="button"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(within(document.querySelector(`[data-fact="${v31Id('a2')}"]`)!).getByText('30 天未使用')).toBeTruthy();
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

  it('a chat-sourced fact quotes the line it was read from', async () => {
    mount(`?still=1&sel=${v31Id('g2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(await within(detail).findByText(/以后提交前先跑一遍 swift test。/)).toBeTruthy();
    expect(within(detail).getByRole('button', { name: /查看对话原文/ })).toBeTruthy();
    expect(within(detail).getByText('由您在对话中直接陈述')).toBeTruthy();
  });

  it('an observed fact names what she saw and opens the 时间 tab of the day she saw it', async () => {
    mount(`?still=1&sel=${v31Id('p3')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
    expect(await within(detail).findByText(/观察摘要：/)).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: /在简报中查看此段/ }));
    expect(window.location.hash).toMatch(/^#\/overview\?/);
    const hash = new URLSearchParams(window.location.hash.split('?')[1]);
    expect(hash.get('tab')).toBe('tm');
    expect(hash.get('date')).toBe('2026-10-24');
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

  it('Enter on a focused row opens that row for editing', async () => {
    mount();
    await openAll();
    const r = row('p1');
    r.focus();
    fireEvent.keyDown(r, { key: 'Enter' });
    const detail = screen.getByRole('complementary', { name: '记忆详情' });
    expect((within(detail).getByRole('textbox', { name: '编辑此条记忆' }) as HTMLTextAreaElement).value).toBe('回答先给结论，再给细节');
  });

  it('修改 edits in the detail column; Enter saves with the row version', async () => {
    mount(`?still=1&sel=${v31Id('p2')}`);
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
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
    expect(screen.queryByRole('complementary', { name: '记忆详情' })).toBeNull();
    fireEvent.click(row('p1'));
    const drawer = await screen.findByRole('dialog', { name: '记忆详情' });
    expect(within(drawer).getByText('回答先给结论，再给细节')).toBeTruthy();
    expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '记忆详情' })).toBeNull());
  });

  it('自动记录 is one 开 / 关 switch: 关 sends PUT /memory/paused once, 开 resumes; 上次整理 is its hover text', async () => {
    mount();
    await openAsks();
    const on = () => within(recSwitch()).getByRole('radio', { name: '开' });
    const off = () => within(recSwitch()).getByRole('radio', { name: '关' });
    expect(on().getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: /暂停记录|恢复记录/ })).toBeNull();
    await waitFor(() => expect(lastRunTip()).toMatch(/^上次整理 \d{2}:\d{2}$/));
    // A second press before agentd answers sends nothing more.
    fireEvent.click(off());
    fireEvent.click(off());
    await waitFor(() => expect(off().getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused')).toEqual([['PUT', '/memory/paused', { paused: true }]]);
    fireEvent.click(on());
    await waitFor(() => expect(on().getAttribute('aria-checked')).toBe('true'));
    expect(sent('PUT', '/memory/paused').at(-1)).toEqual(['PUT', '/memory/paused', { paused: false }]);
  });

  it('disconnected: 自动记录 stays in place, off-limits, and says why', async () => {
    mount('?still=1&demo=disconnected');
    await waitFor(() => expect(recSwitch()).toBeTruthy(), { timeout: 3000 });
    expect(recSwitch().closest('[title]')?.getAttribute('title')).toBe('后台服务未运行，无法读取或写入记忆；请重启后台服务后恢复。');
    fireEvent.click(within(recSwitch()).getByRole('radio', { name: '关' }));
    expect(sent('PUT', '/memory/paused')).toEqual([]);
  });

  it('a search in the top bar leaves 待确认 for the matching memories under 全部', async () => {
    mount();
    await openAsks();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索记忆' }), { target: { value: '周报' } });
    await waitFor(() => expect(rows().sort()).toEqual(['g1', 'x3'].map(v31Id).sort()));
    expect(cell('全部').getAttribute('aria-pressed')).toBe('true');
    expect(asks()).toEqual([]);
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
    const detail = await screen.findByRole('complementary', { name: '记忆详情' });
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

describe('memory › 回顾', () => {
  it('前往简报 opens the 时间 tab of the record\'s day', async () => {
    mount('?still=1&view=activity');
    const record = await screen.findByRole('button', { name: /核对渲染测试结果/ }, { timeout: 3000 });
    const at = Date.parse(record.querySelector('time')!.getAttribute('dateTime')!);
    fireEvent.click(record);
    const detail = await screen.findByRole('complementary', { name: '活动记录详情' });
    fireEvent.click(within(detail).getByRole('button', { name: /前往简报/ }));
    expect(window.location.hash).toMatch(/^#\/overview\?/);
    const hash = new URLSearchParams(window.location.hash.split('?')[1]);
    expect(hash.get('tab')).toBe('tm');
    expect(hash.get('date')).toBe(dayKey(at));
  });
});

describe('memory › demos', () => {
  it('sparse: no asks, so it opens on 全部 without a 待确认 cell', async () => {
    mount('?still=1&demo=sparse');
    await waitFor(() => expect(rows().length).toBeGreaterThan(0), { timeout: 3000 });
    expect(cell('全部').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /^等你确认/ })).toBeNull();
    expect(asks()).toEqual([]);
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

  it('paused: the 自动记录 switch is off', async () => {
    mount('?still=1&demo=paused');
    await openAsks();
    expect(within(recSwitch()).getByRole('radio', { name: '关' }).getAttribute('aria-checked')).toBe('true');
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

  it('no usage_cap: 自动记录 says 上次整理 on hover and nothing says 因用量上限暂停', async () => {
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
