import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey } from '../../src/domain';
import { clock } from '../../src/pages/overview/load';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { OverviewPage } from '../../src/pages/overview/Page';
import type { BriefRange } from '../../src/pages/overview/briefDay';
import { hm, hourStack, rangeOf, shift } from '../../src/pages/overview/stats';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { isDisabled } from './dom';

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

function mount(search = '', Page = OverviewPage) {
  const root = createRootRoute({ component: () => <Page /> });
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

  it('opens with 屏幕感知 off: the hour bars are her minutes, and 应用 says what turns it on', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id === 'daily_brief'])));
    window.location.hash = '#/overview?sw=voice';
    mount('', OverviewGate);
    await screen.findByRole('table', { name: '角色每小时在桌面（分钟）' }, { timeout: 3000 });
    expect(cells('角色每小时在桌面（分钟）').reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(document.querySelector('[inert] [data-page="overview"]')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(await screen.findByRole('button', { name: '开启屏幕感知' })).toBeTruthy();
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
      expect(isDisabled(c)).toBe(true);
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
    expect(isDisabled(cell)).toBe(true);
    expect(cell.getAttribute('title')).toBe('最多可回溯 6 天');
    fireEvent.click(cell);
    await settle();
    expect(String((router.state.location.search as Record<string, unknown>).range).replaceAll('"', '')).toBe('30');
    expect(isDisabled(document.querySelector<HTMLButtonElement>(`[data-cal-day="${shift(today, -6)}"]`)!)).toBe(false);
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
});
