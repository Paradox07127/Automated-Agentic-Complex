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
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { DayView } from '../../src/pages/overview/DayView';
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
    expect(block('角色在桌面上').textContent).toContain(`你在电脑前 ${hm(total)}`);
  });

  it('with 屏幕感知 off draws no hour bars and no apps, and says why', async () => {
    pluginsOn('daily_brief', 'personal_agent', 'coding_sessions', 'light_ai', 'voice');
    window.location.hash = '#/?sw=agent,code,voice';
    mount();
    await screen.findByRole('group', { name: /^角色开口/ }, { timeout: 3000 });
    await settle();
    expect(screen.queryByRole('table', { name: '每小时在电脑前（分钟）' })).toBeNull();
    expect(screen.getByRole('region', { name: '每小时' }).textContent).toContain('屏幕感知关着');
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(screen.getByRole('region', { name: '这一天' }).textContent).toContain('屏幕感知关着');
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
    await screen.findByRole('group', { name: /^角色开口/ }, { timeout: 3000 });
    await settle();
    expect(paths.filter((p) => p.startsWith('/character/runtime'))).toEqual([]);
  });
});

describe('每日简报 · 7 天 / 30 天', () => {
  it('7 天 reads /brief/range for the 7 days ending on the day, and 角色开口 is the heat map’s sum', async () => {
    pluginsOn();
    const paths = spy();
    mount('&range=7');
    await screen.findByRole('table', { name: /^热点图/ }, { timeout: 3000 });
    const today = dayKey(clock());
    const { from, to } = rangeOf('7', today, today);
    expect(paths).toContain(`/brief/range?from=${from}&to=${to}`);
    expect(paths.some((p) => p.startsWith('/brief/day'))).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: '对话' }));
    const said = cells(screen.getByRole('table', { name: /^热点图/ }).getAttribute('aria-label')!).reduce((a, b) => a + b, 0);
    expect(block('角色开口').querySelector('b')?.textContent).toBe(String(said));
  });

  it('30 天 says the app ranking covers only the days from apps_from on', async () => {
    pluginsOn();
    mount('&range=30');
    await screen.findByRole('table', { name: /^热点图/ }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('radio', { name: '应用' }));
    expect(screen.getByRole('region', { name: '30 天合计' }).textContent).toMatch(/只有 \d+\.\d\d 起的 7 天/);
  });

  it('a range starting past 90 days back starts at the 90th day', () => {
    expect(rangeOf('30', '2026-08-01', '2026-10-29')).toEqual({ from: '2026-07-31', to: '2026-08-01' });
  });
});

const z = () => Array.from({ length: 24 }, () => 0);
const at = (h: number, v: number) => z().map((x, i) => (i === h ? v : x));

describe('每日简报 · 每小时柱按类别分段，下面是角色状态带', () => {
  it('splits each hour into its categories and the plain rest, the parts adding up to the hour', () => {
    const total = at(9, 50);
    const cats = ['coding', 'chat', 'media', 'browsing', 'files'].map((key, i) => ({ key, minutes: 0, hours: at(9, 10 - i) }));
    const st = hourStack(cats, total)!;
    expect(st.keys).toEqual(['coding', 'chat', 'media', 'other']);
    expect(st.rows[9]).toEqual([10, 9, 8, 13, 10]);
    for (let h = 0; h < 24; h += 1) expect(st.rows[h]!.reduce((a, b) => a + b, 0)).toBeCloseTo(total[h]!);
    // Categories over the hour's total shrink to it.
    expect(hourStack([{ key: 'coding', minutes: 0, hours: at(9, 80) }], total)!.rows[9]).toEqual([50, 0]);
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
      const parts = [...container.querySelectorAll(`svg rect[data-seg][x="${h * 10 + 1}"]`)].map((r) => Number(r.getAttribute('height')));
      expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(Math.min(60, hours[h]!));
    }
    const band = screen.getByRole('img', { name: '角色每小时的姿态' });
    const best = stanceBand(day.her.state_hours)!;
    for (const r of band.querySelectorAll('rect')) expect(r.getAttribute('data-state')).toBe(best[Number(r.getAttribute('x'))]);
  });

  it('falls back to plain bars and no band without category hours or stance hours', async () => {
    const day = await read();
    const bare: BriefDay = { ...day, focus: { ...day.focus, categories: day.focus.categories.map(({ key, minutes }) => ({ key, minutes }) as never) }, her: { ...day.her, state_hours: null } };
    const { container } = draw(bare);
    expect(container.querySelectorAll('rect[data-seg]')).toHaveLength(0);
    expect(container.querySelectorAll('svg rect').length).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: '角色每小时的姿态' })).toBeNull();
  });
});
