// 每日简报的「当日动态」「时间」页签：开关决定换哪一块，网站没有记录时不占位，时间页签里有这一天的时间线。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { DEFAULT_PINS, type BriefDay } from '../../src/pages/overview/briefDay';
import type { BriefTabProps } from '../../src/pages/overview/briefTabs';
import { HerTab } from '../../src/pages/overview/HerTab';
import { TimeTab, type DayTimelineLift } from '../../src/pages/overview/TimeTab';
import type { TimelineEntry } from '../../src/pages/overview/today';
import type { Session } from '../../src/domain';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const read = async (sw?: string) => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const r = await bridge.agentd.request<BriefDay>('GET', `/brief/day?date=2026-11-20${sw == null ? '' : `&sw=${sw}`}`);
  if (!r.body) throw new Error('no body');
  return r.body;
};

const draw = (tab: ReactNode) => render(<QueryClientProvider client={createQueryClient()}>{tab}</QueryClientProvider>);
// The time tab reads the demo flags from the URL for its timeline.
const routed = (tab: ReactNode) => {
  const router = createRouter({ routeTree: createRootRoute({ component: () => tab }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
};
const props = (day: BriefDay): BriefTabProps => ({ day, pins: DEFAULT_PINS, onPins: () => {}, go: () => {}, links: {} });
const noLine: DayTimelineLift = { q: { status: 'success', data: [] }, summaries: [], now: 0, onJumpSession: () => {} };
const panel = (name: string) => screen.queryByRole('region', { name });
/** Picks a ranking in the 排行 card's segmented switch. */
const rank = (label: string) => fireEvent.click(screen.getByRole('radio', { name: label }));

describe('brief her tab', () => {
  it('shows her tools when every switch is on', async () => {
    draw(<HerTab {...props(await read())} />);
    expect(panel('高频动作')).not.toBeNull();
    rank('工具');
    expect(panel('工具执行')).not.toBeNull();
    expect(screen.queryByRole('radio', { name: '桌面' })).toBeNull();
  });

  it('shows how often you touched her in the side column when voice is off', async () => {
    draw(<HerTab {...props(await read('scr,read'))} />);
    const side = screen.getByRole('region', { name: '角色动态' });
    expect(side.textContent).not.toContain('语音输出');
    expect(side.textContent).toContain('互动触碰');
  });

  it('labels the line count 发言 only; 主动触发原因 already says how many were hers', async () => {
    draw(<HerTab {...props(await read())} />);
    expect(screen.getByRole('region', { name: '角色动态' }).textContent).not.toContain('主动');
  });

  it('shows her desk and her voice when only voice is on', async () => {
    draw(<HerTab {...props(await read('voice'))} />);
    expect(screen.queryByRole('radio', { name: '工具' })).toBeNull();
    rank('桌面');
    expect(panel('桌面行为')).not.toBeNull();
    const side = screen.getByRole('region', { name: '角色动态' });
    expect(side.textContent).toContain('语音输出');
  });

  it('shows her tool run time and desk minutes in whole minutes', async () => {
    const day = await read();
    draw(<HerTab {...props({ ...day, her: { ...day.her, tools: { ...day.her.tools, run_minutes: 69.10251139799754 } } })} />);
    rank('工具');
    expect(document.body.textContent).not.toMatch(/\d\.\d+ ?[hm]/);
    expect(document.body.textContent).toContain('1 h 09 m');
    cleanup();
    // Her desk shows when voice is the only switch on.
    const quiet = await read('voice');
    const desk = [{ key: 'window_top', label: 'window_top', count: 1, minutes: 12.345678 }];
    draw(<HerTab {...props({ ...quiet, her: { ...quiet.her, desk } })} />);
    rank('桌面');
    expect(panel('桌面行为')?.textContent).toContain('12 m');
    expect(document.body.textContent).not.toMatch(/\d\.\d+ ?[hm]/);
  });

  it('names why she spoke in the display language, and a kind it does not know by agentd’s label', async () => {
    const day = await read();
    const why = [{ key: 'break', label: 'break', count: 2 }, { key: 'new_kind', label: 'new_kind', count: 1 }];
    draw(<HerTab {...props({ ...day, her: { ...day.her, why } })} />);
    rank('触发');
    expect(screen.getByRole('img', { name: /^主动触发原因：/ }).getAttribute('aria-label')).toBe('主动触发原因：休息提醒 2 次，new_kind 1 次');
    cleanup();
    await act(() => i18n.changeLanguage('en'));
    try {
      draw(<HerTab {...props({ ...day, her: { ...day.her, why } })} />);
      rank('Triggers');
      expect(screen.getByRole('img', { name: /^Why the Operator Spoke Up: / }).getAttribute('aria-label')).toBe('Why the Operator Spoke Up: Break reminder 2 times, new_kind 1 time');
      expect(screen.getByText('You replied')).not.toBeNull();
      expect(screen.getByText('No reply from you')).not.toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });
});

describe('brief time tab', () => {
  it('lists sites when there are any', async () => {
    routed(<TimeTab {...props(await read())} dayTimeline={noLine} />);
    expect(await screen.findByRole('region', { name: '11 月 20 日时间线' })).not.toBeNull();
    expect(panel('应用')).not.toBeNull();
    expect(panel('网站')).not.toBeNull();
  });

  it('jumps to the terminal of a registered coding session on the timeline', async () => {
    const day = await read();
    const jump = vi.fn();
    const t0 = new Date(`${day.date}T10:00:00`).getTime();
    const reg = { id: 'claude:x' } as Session;
    const entry: TimelineEntry = { id: 'seg:x', t0, t1: t0 + 600_000, title: '修登录', source: 'claude', taskId: null, open: { session: reg }, origin: 'segment' };
    routed(<TimeTab {...props(day)} dayTimeline={{ q: { status: 'success', data: [entry] }, summaries: [], now: t0 + 3_600_000, onJumpSession: jump }} />);
    fireEvent.click((await screen.findByText('修登录')).closest('[data-entry]')!.querySelector('button')!);
    expect(jump).toHaveBeenCalledWith(reg);
  });

  it('opens an episode of a past day on that day', async () => {
    const day = await read();
    const spy = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const t0 = new Date(`${day.date}T10:00:00`).getTime();
    const entry: TimelineEntry = { id: 'ep:41', t0, t1: t0 + 600_000, title: '整理发布清单', source: 'app', taskId: null, open: { ep: '41' }, origin: 'episode' };
    routed(<TimeTab {...props(day)} dayTimeline={{ q: { status: 'success', data: [entry] }, summaries: [], now: t0 + 3_600_000, onJumpSession: () => {} }} />);
    fireEvent.click((await screen.findByText('整理发布清单')).closest('[data-entry]')!.querySelector('button')!);
    await waitFor(() => expect(spy.mock.calls.map(([, p]) => p)).toContain(`/episodes?date=${day.date}`));
  });

  it('shows minutes as whole minutes, with an hour carried when they round up to 60', async () => {
    const day = await read();
    const focus = { ...day.focus, away_min: 8.774978999296824, longest: { start: day.focus.longest?.start ?? 0, minutes: 119.97 },
      apps: [{ name: 'Code', minutes: 85.57596764564514 }], sites: [{ host: 'example.com', minutes: 3.1192379037539166 }] };
    routed(<TimeTab {...props({ ...day, focus, items: { ...day.items, fg: { ...day.items.fg, today: 35.73255178133647 } } })} dayTimeline={noLine} />);
    await screen.findByRole('region', { name: '应用' });
    const shown = [document.body.textContent, ...[...document.querySelectorAll('[title],[aria-label]')].map((e) => `${e.getAttribute('title')} ${e.getAttribute('aria-label')}`)].join(' ');
    expect(shown).not.toMatch(/\d\.\d+ ?[hm]/);
    expect(shown).toContain('1 h 26 m');
    expect(shown).toContain('3 m');
    expect(document.body.textContent).toContain('2h00m');
  });

  it('drops the sites panel when sites are empty', async () => {
    const day = await read('scr');
    expect(day.focus.sites).toEqual([]);
    routed(<TimeTab {...props(day)} dayTimeline={noLine} />);
    expect(await screen.findByRole('region', { name: '应用' })).not.toBeNull();
    expect(panel('网站')).toBeNull();
  });
});
