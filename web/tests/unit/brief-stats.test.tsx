// 每日简报统计页：日 / 7 天 / 30 天读哪些接口，数字块和图里的数对得上，开关关着时不请求、不画空图。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey } from '../../src/domain';
import { clock } from '../../src/pages/overview/load';
import { OverviewPage } from '../../src/pages/overview/Page';
import type { BriefDay, BriefRange } from '../../src/pages/overview/briefDay';
import { DayView } from '../../src/pages/overview/DayView';
import { dayEvents, type DayEvent } from '../../src/pages/overview/events';
import { hm, hourStack, rangeOf, shift, stanceBand } from '../../src/pages/overview/stats';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.restoreAllMocks();
  pluginsReset();
});

function spy() {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  const paths: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    paths.push(path);
    return (await real(method, path, body)) as never;
  });
  return paths;
}

function mount(search = '') {
  const root = createRootRoute({ component: () => <OverviewPage /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 300)));

/** The numbers in a chart's screen-reader table, its first column (the row names) left out. */
function cells(name: string): number[] {
  const table = screen.getByRole('table', { name });
  return within(table)
    .getAllByRole('cell')
    .map((c) => Number(c.textContent));
}

const block = (label: string) => screen.getByRole('group', { name: new RegExp(`^${label}`) });

describe('每日简报 · 日', () => {
  it('reads /brief/day for the day and the 7 days before it for the dashed average', async () => {
    pluginsOn();
    const paths = spy();
    mount();
    await screen.findByRole('table', { name: '每小时在电脑前（分钟）' }, { timeout: 3000 });
    const today = dayKey(clock());
    expect(paths).toContain(`/brief/day?date=${today}`);
    expect(paths).toContain(`/brief/range?from=${shift(today, -7)}&to=${shift(today, -1)}`);
  });

  it('writes under 她在桌面上 the same 在电脑前 time the hour bars add up to', async () => {
    pluginsOn();
    mount();
    await screen.findByRole('table', { name: '每小时在电脑前（分钟）' }, { timeout: 3000 });
    await settle();
    const bars = cells('每小时在电脑前（分钟）');
    expect(bars).toHaveLength(24);
    const total = bars.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(0);
    // The wide block writes the time with its units small and no space: 前台使用 4h40m.
    expect(block('桌面陪伴时长').textContent).toContain(`前台使用 ${hm(total).replace(' ', '')}`);
  });

  it('with 屏幕感知 off draws no hour bars and no apps, and says why', async () => {
    pluginsOn('daily_brief', 'personal_agent', 'coding_sessions', 'light_ai', 'voice');
    window.location.hash = '#/?sw=agent,code,voice';
    mount();
    await screen.findByRole('group', { name: /^角色发言/ }, { timeout: 3000 });
    await settle();
    expect(screen.queryByRole('table', { name: '每小时在电脑前（分钟）' })).toBeNull();
    expect(screen.getByRole('region', { name: '每小时' }).textContent).toContain('屏幕感知关着');
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(screen.getByRole('region', { name: '这一天' }).textContent).toContain('屏幕感知已关闭');
  });

  it('lists 待处理 in 这一天发生的事 as landings, and a row opens the tasks page on it', async () => {
    pluginsOn();
    window.location.hash = '';
    mount();
    const list = await screen.findByRole('region', { name: '这一天发生的事' }, { timeout: 3000 });
    await settle();
    const row = list.querySelector<HTMLElement>('[data-nav-target^="item-"]')!;
    expect(list.querySelector('[data-nav-target="pending"]')).not.toBeNull();
    expect(list.querySelector('[data-nav-target="reminders"]')).not.toBeNull();
    fireEvent.click(within(row).getByRole('button'));
    expect(window.location.hash).toMatch(/^#\/tasks\?sel=/);
  });

  it('reads no kernel settings while the kernels are off', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id === 'daily_brief' || p.id === 'screen_awareness'])));
    const paths = spy();
    mount();
    await screen.findByRole('group', { name: /^角色发言/ }, { timeout: 3000 });
    await settle();
    expect(paths.filter((p) => p.startsWith('/character/runtime'))).toEqual([]);
  });
});

describe('每日简报 · 7 天 / 30 天', () => {
  /** The range the page reads for `view` ending today, as the fake bridge answers it. */
  const rangeFor = async (view: '7' | '30') => {
    const today = dayKey(clock());
    const { from, to } = rangeOf(view, today, today);
    return (await getBridge().agentd.request<BriefRange>('GET', `/brief/range?from=${from}&to=${to}`)).body!;
  };
  const cellsOf = () => [...document.querySelectorAll<HTMLElement>('[data-cal-day]')];

  it('7 天 reads /brief/range for the 7 days ending on the day and draws one cell a day with its 对话 count', async () => {
    pluginsOn();
    const paths = spy();
    mount('&range=7');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    const today = dayKey(clock());
    const { from, to } = rangeOf('7', today, today);
    expect(paths).toContain(`/brief/range?from=${from}&to=${to}`);
    expect(paths.some((p) => p.startsWith('/brief/day'))).toBe(false);
    const range = await rangeFor('7');
    expect(cellsOf().map((c) => c.dataset.calDay)).toEqual(range.days.map((d) => d.date));
    expect(cellsOf().map((c) => c.querySelector('b')?.textContent ?? null)).toEqual(range.days.map((d) => (d.recorded ? String(d.total.said) : null)));
    const said = range.days.reduce((a, d) => a + d.total.said, 0);
    expect(block('角色发言').querySelector('b')?.textContent).toBe(String(said));
  });

  it('shades a cell by its count: 0 is the empty level, the busiest day the deepest', async () => {
    pluginsOn();
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      if (path.startsWith('/brief/range')) (r.body as BriefRange).days[3]!.total.said = 0;
      return r as never;
    });
    mount('&range=7');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    const cells = cellsOf();
    expect(cells[3]!.dataset.l).toBe('0');
    const counts = cells.map((c) => Number(c.querySelector('b')?.textContent ?? -1));
    expect(cells[counts.indexOf(Math.max(...counts))]!.dataset.l).toBe('4');
    expect(new Set(cells.map((c) => c.dataset.l)).size).toBeGreaterThan(1);
  });

  it('30 天 lays the days out a week a row, Monday first, and a cell opens that day', async () => {
    pluginsOn();
    const router = mount('&range=30');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    const range = await rangeFor('30');
    const cells = cellsOf();
    expect(cells).toHaveLength(range.days.length);
    const first = new Date(`${range.days[0]!.date}T12:00:00`).getDay();
    expect(Number(cells[0]!.style.gridColumnStart)).toBe(((first + 6) % 7) + 1);
    expect(cells[5]!.getAttribute('title')).toBe(`对话 ${range.days[5]!.total.said} 次 │ 主动 ${range.days[5]!.total.self} │ 回复 ${range.days[5]!.total.replied}`);
    fireEvent.click(cells[5]!);
    await settle();
    const search = router.state.location.search as Record<string, unknown>;
    expect(String(search.range).replaceAll('"', '')).toBe('d');
    expect(search.date).toBe(range.days[5]!.date);
  });

  it('draws a day agentd kept no record of hatched, without a number, not to be opened; a recorded day without talk stays a 0 cell', async () => {
    pluginsOn();
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    const empty = () => ({ active_min: 0, said: 0, self: 0, replied: 0, done: 0, err: 0 });
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      if (path.startsWith('/brief/range')) {
        const days = (r.body as BriefRange).days;
        for (const [i, recorded] of [[1, false], [2, true], [4, false]] as const) {
          days[i]!.total = empty();
          days[i]!.recorded = recorded;
        }
        days[3]!.recorded = true;
      }
      return r as never;
    });
    const router = mount('&range=7');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    const cells = cellsOf();
    for (const c of [cells[1]!, cells[4]!]) {
      expect(c.dataset.none).toBe('true');
      expect(c.querySelector('b')).toBeNull();
      expect((c as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(c);
    }
    await settle();
    expect(String((router.state.location.search as Record<string, unknown>).range).replaceAll('"', '')).toBe('7');
    expect(cells[2]!.dataset.none).toBeUndefined();
    expect(cells[2]!.dataset.l).toBe('0');
    expect(cells[2]!.querySelector('b')?.textContent).toBe('0');
    expect(cells[3]!.dataset.none).toBeUndefined();
    expect(screen.getByText('无记录')).toBeTruthy();
  });

  it('has no hour heat map and no per-day bars any more', async () => {
    pluginsOn();
    mount('&range=30');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    expect(screen.queryByRole('table', { name: /^热点图/ })).toBeNull();
    expect(screen.queryByRole('region', { name: '每天' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: '热点图统计项' })).toBeNull();
  });

  it('30 天 says the app ranking covers only the days from apps_from on', async () => {
    pluginsOn();
    mount('&range=30');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(screen.getByRole('region', { name: '近 30 日合计' }).textContent).toMatch(/仅展示 \d+\.\d\d 起的 7 天/);
  });

  /** Lets each /brief/range answer be changed before the page sees it; `retention` is agentd's history_retention. */
  const answer = (edit: (r: BriefRange) => void, retention?: string) => {
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      if (path.startsWith('/brief/range')) edit(r.body as BriefRange);
      if (retention && path.startsWith('/character/runtime')) (r.body as { history_retention: string }).history_retention = retention;
      return r as never;
    });
  };

  it('names the real span of the app ranking for a range ending before today, and says the records are gone past it', async () => {
    pluginsOn();
    const today = dayKey(clock());
    answer((r) => {
      r.apps_from = r.to < shift(today, -6) ? null : shift(today, -6);
      if (!r.apps_from) r.apps = [];
    });
    mount(`&range=30&date=${shift(today, -2)}`);
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(screen.getByRole('region', { name: '近 30 日合计' }).textContent).toMatch(/仅展示 \d+\.\d\d 起的 5 天/);
    cleanup();
    mount(`&range=30&date=${shift(today, -10)}`);
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    const side = screen.getByRole('region', { name: '近 30 日合计' }).textContent;
    expect(side).toContain('应用使用记录仅保留 7 天');
    expect(side).not.toContain('无前台应用使用记录');
  });

  it('shows no daily average while no day of the range was recorded', async () => {
    pluginsOn();
    answer((r) => {
      for (const d of r.days) {
        d.recorded = false;
        d.total = { active_min: 0, said: 0, self: 0, replied: 0, done: 0, err: 0 };
      }
    });
    mount('&range=7');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    const active = block('日均使用时长');
    expect(active.getAttribute('aria-label')).toBe('日均使用时长 无记录');
    expect(active.textContent).not.toContain(hm(0));
    for (const label of ['角色发言', '已完成任务', '异常']) expect(block(label).textContent).not.toContain('日均 0');
  });

  it('does not open a recorded day past the history retention', async () => {
    pluginsOn();
    const today = dayKey(clock());
    const old = shift(today, -10);
    answer((r) => {
      for (const d of r.days) if (d.date === old) d.recorded = true;
    }, '7d');
    const router = mount('&range=30');
    await screen.findByRole('table', { name: /^对话日历/ }, { timeout: 3000 });
    await settle();
    const cell = document.querySelector<HTMLButtonElement>(`[data-cal-day="${old}"]`)!;
    expect(cell.disabled).toBe(true);
    expect(cell.getAttribute('title')).toBe('最多可回溯 6 天');
    fireEvent.click(cell);
    await settle();
    expect(String((router.state.location.search as Record<string, unknown>).range).replaceAll('"', '')).toBe('30');
    expect(document.querySelector<HTMLButtonElement>(`[data-cal-day="${shift(today, -6)}"]`)!.disabled).toBe(false);
  });

  it('a range starting past 90 days back starts at the 90th day', () => {
    expect(rangeOf('30', '2026-08-01', '2026-10-29')).toEqual({ from: '2026-07-31', to: '2026-08-01' });
  });
});

const z = () => Array.from({ length: 24 }, () => 0);
const at = (h: number, v: number) => z().map((x, i) => (i === h ? v : x));

describe('每日简报 · 每小时柱按类别分段，下面是角色状态带', () => {
  it('splits each hour into 工作, 沟通, 娱乐 and 其他, the minutes no category claims going to 其他', () => {
    const total = at(9, 50);
    const cats = ['coding', 'chat', 'media', 'browsing', 'files'].map((key, i) => ({ key, minutes: 0, hours: at(9, 10 - i) }));
    const st = hourStack(cats, total)!;
    // coding 10 → 工作; chat 9 → 沟通; media 8 + browsing 7 → 娱乐; files 6 and the 10 left → 其他.
    expect(st.rows[9]).toEqual([10, 9, 15, 16]);
    for (let h = 0; h < 24; h += 1) expect(st.rows[h]!.reduce((a, b) => a + b, 0)).toBeCloseTo(total[h]!);
    // Categories over the hour's total shrink to it.
    expect(hourStack([{ key: 'coding', minutes: 0, hours: at(9, 80) }], total)!.rows[9]).toEqual([50, 0, 0, 0]);
  });

  it('colours each band cell by the stance with the most minutes that hour, and leaves empty hours blank', () => {
    const band = stanceBand({ sit: at(9, 30), sit_window: at(10, 5), stand: at(9, 31), walk: z() })!;
    expect(band[9]).toBe('stand');
    expect(band[10]).toBe('sit_window');
    expect(band[11]).toBeNull();
  });

  const draw = (day: BriefDay) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <DayView day={day} isToday avg={null} events={[]} side="her" onSide={() => {}} go={() => {}} onErrors={() => {}} />
      </QueryClientProvider>,
    );
  const read = async () => (await getBridge().agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;

  it('draws the stacked bars and the stance band, each bar part summing to its hour', async () => {
    const day = await read();
    const { container } = draw(day);
    const hours = day.items.fg.hours!;
    for (let h = 0; h < 24; h += 1) {
      const parts = [...container.querySelectorAll(`svg rect[data-cat][x="${h * 10 + 0.6}"]`)].map((r) => Number(r.getAttribute('height')));
      expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(Math.min(60, hours[h]!));
    }
    const band = screen.getByRole('img', { name: '角色每小时姿态分布' });
    const best = stanceBand(day.her.state_hours)!;
    for (const r of band.querySelectorAll('rect')) expect(r.getAttribute('data-state')).toBe(best[Number(r.getAttribute('x'))]);
  });

  it('falls back to plain bars and no band without category hours or stance hours', async () => {
    const day = await read();
    const bare: BriefDay = { ...day, focus: { ...day.focus, categories: day.focus.categories.map(({ key, minutes }) => ({ key, minutes }) as never) }, her: { ...day.her, state_hours: null } };
    const { container } = draw(bare);
    expect(container.querySelectorAll('rect[data-cat]')).toHaveLength(0);
    expect(container.querySelectorAll('svg rect').length).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: '角色每小时姿态分布' })).toBeNull();
  });
});

describe('每日简报 · 这一天发生的事和事件标记', () => {
  const read = async () => (await getBridge().agentd.request<BriefDay>('GET', `/brief/day?date=${dayKey(clock())}`)).body!;
  const s = (h: number, day: BriefDay) => new Date(`${day.date}T00:00:00`).getTime() / 1000 + h * 3600;

  it('lists her window seats, the new memories, a pause and time away, but not a meeting', async () => {
    const base = await read();
    const day: BriefDay = {
      ...base,
      errors: [],
      her: { ...base.her, lines: [], seats: [{ start: s(13.5, base), end: s(14.25, base) }] },
      focus: { ...base.focus, quiet: [{ kind: 'meeting', start: s(10, base), end: s(10.5, base) }, { kind: 'pause', start: s(11, base), end: s(12, base) }], away: [[s(18, base), s(19.5, base)]] },
      memories: [{ at: s(9, base), text: '周末想去看展', pending: true }],
      reminders: [],
    };
    const rows = dayEvents({ day, done: [], pending: [], convs: [], dev: false }).map((e) => [e.kind, e.who, e.title, e.note]);
    expect(rows).toEqual([
      ['mem', '新记住', '周末想去看展', '等你确认'],
      ['you', '用户', '暂停观察 1 小时', expect.stringMatching(/^至 /)],
      ['seat', '角色', '坐到窗口顶上', '45 分钟'],
      ['away', '离开', '离开电脑 1 小时 30 分', ''],
    ]);
  });

  it('marks the done, failed, reminder, talk, question and memory events on the lane under the bars', async () => {
    const day = await read();
    const at = (h: number) => s(h, day) * 1000;
    const events: DayEvent[] = (['done', 'err', 'rem', 'talk', 'ask', 'mem', 'her', 'seat', 'you', 'away'] as const).map((kind, i) => ({ key: kind, at: at(8 + i), kind, who: '', title: kind, note: '' }));
    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <DayView day={day} isToday avg={null} events={events} side="her" onSide={() => {}} go={() => {}} onErrors={() => {}} />
      </QueryClientProvider>,
    );
    const lane = screen.getByRole('img', { name: '这一天的事在每小时柱下的标记' });
    expect([...lane.querySelectorAll('i')].map((m) => m.getAttribute('data-kind'))).toEqual(['done', 'err', 'rem', 'talk', 'ask', 'mem']);
    expect((lane.querySelector('i[data-kind="done"]') as HTMLElement).style.left).toBe(`${(8 / 24) * 100}%`);
    // A seat shows in the list only: its row's mark, none on the lane.
    expect(container.querySelectorAll('i[data-kind="seat"]').length).toBe(1);
  });

  it('names the bar parts 工作 沟通 娱乐 其他 and groups why she spoke up under their short names', async () => {
    const base = await read();
    const day: BriefDay = { ...base, her: { ...base.her, why: [{ key: 'break', label: 'break', count: 2 }, { key: 'comment', label: 'comment', count: 2 }, { key: 'water', label: 'water', count: 1 }, { key: 'back', label: 'back', count: 1 }] } };
    render(
      <QueryClientProvider client={createQueryClient()}>
        <DayView day={day} isToday avg={null} events={[]} side="her" onSide={() => {}} go={() => {}} onErrors={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('region', { name: '每小时' }).textContent).toContain('工作沟通娱乐其他');
    expect(screen.getByText('提醒 3 · 问候 1 · 闲聊 2')).toBeTruthy();
  });
});
