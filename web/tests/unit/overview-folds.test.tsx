// 每日简报 › 总览 rows: every list is deep grey rows under a head with its count; past 4 rows the rest fold under 「另有 N 项」,
// the reminders already rung fold past 3; the readouts are tiles and the 7-day comparison is left to 明细.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { Task } from '../../src/domain/work';
import { DEFAULT_PINS, type BriefDay } from '../../src/pages/overview/briefDay';
import type { Reminder } from '../../src/pages/overview/load';
import type { DayConv } from '../../src/pages/overview/loadBrief';
import { OverviewTab, type OverviewTabProps } from '../../src/pages/overview/OverviewTab';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete window.agenticComplex;
});

const T0 = new Date('2026-11-20T09:00:00').getTime();
const task = (i: number, failed = false) => ({ task: { id: `t${i}`, title: `任务 ${i}`, source: 'role', updated_at: T0 + i * 60_000 } as Task, failed });
const conv = (i: number): DayConv => ({ id: `c${i}`, title: `话题 ${i}`, busy: false, updated_at: T0 + i * 60_000, turn_count: 2, turns: [{ t0: T0 + i * 60_000, t1: T0 + i * 60_000 }], last: null });
const reminder = (i: number, triggered: boolean): Reminder => ({ id: `r${i}`, title: `提醒 ${i}`, due_at: T0 + i * 3_600_000, triggered, seen_at: null });

async function draw(over: Partial<OverviewTabProps>) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const day = (await bridge.agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;
  const props: OverviewTabProps = { day, pins: DEFAULT_PINS, onPins: () => {}, go: () => {}, links: {}, isToday: true, line: { text: '今天 3 个智能体会话。', origin: 'local', at: null }, pending: null, running: null, done: [], convs: [], reminders: [], onTask: () => {}, goPage: () => {}, ...over };
  render(
    <QueryClientProvider client={createQueryClient()}>
      <OverviewTab {...props} />
    </QueryClientProvider>,
  );
  return day;
}

const sec = (name: string) => screen.getByRole('region', { name });
const rows = (name: string, re: RegExp) => within(sec(name)).queryAllByRole('button', { name: re });

describe('总览 rows', () => {
  it('lists up to 4 rows flat; past that the first 3 show and the rest fold under 另有 N 项 with their titles', async () => {
    await draw({ done: [task(5), task(4), task(3), task(2), task(1)], convs: [conv(4), conv(3), conv(2), conv(1)] });
    expect(sec('今日结束').querySelector('header')?.textContent).toBe('今日结束5');
    expect(rows('今日结束', /^任务/)).toHaveLength(3);
    const more = within(sec('今日结束')).getByRole('button', { name: /^另有 2 项/ });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(sec('今日结束').textContent).toContain('任务 2 │ 任务 1');
    fireEvent.click(more);
    expect(rows('今日结束', /^任务/)).toHaveLength(5);
    expect(rows('今日对话', /^话题/)).toHaveLength(4);
  });

  it('a failed task has a red edge and says 出错; a failed read says so', async () => {
    await draw({ done: [task(2), task(1, true)], convs: null });
    expect(within(sec('今日结束')).getByRole('button', { name: /^任务 1 角色任务 │ 出错/ })).toBeTruthy();
    expect(sec('今日结束').querySelector('[data-tone="fail"]')).not.toBeNull();
    expect(sec('今日对话').textContent).toContain('未能读取对话记录');
  });

  it('a row opens its task', async () => {
    let opened = '';
    await draw({ done: [task(1)], onTask: (id) => (opened = id) });
    fireEvent.click(rows('今日结束', /^任务 1/)[0]!);
    expect(opened).toBe('t1');
  });

  it('the ended tasks are 今日结束 today and 当日结束 on a past day, a different name from the 已完成任务 readout', async () => {
    await draw({ isToday: false, done: [task(1)] });
    expect(sec('当日结束')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '今日结束' })).toBeNull();
  });

  it('reminders already rung fold under the ones still to come once the list passes 3 rows', async () => {
    await draw({ reminders: [reminder(1, true), reminder(2, true), reminder(3, false), reminder(4, false)] });
    const shut = within(sec('提醒')).getByRole('button', { name: /^已提醒/ });
    expect(shut.getAttribute('aria-expanded')).toBe('false');
    expect(sec('提醒').textContent).toContain('提醒 1 10:00 │ 提醒 2 11:00');
    expect(sec('提醒').textContent).toMatch(/提醒 3.*提醒 4/);
    fireEvent.click(shut);
    expect(sec('提醒').textContent).toMatch(/提醒 3.*提醒 4.*提醒 1.*提醒 2/);
  });

  it('a past day has no 提醒 section: the snapshot holds no reminders rung on other days', async () => {
    await draw({ isToday: false, reminders: [] });
    expect(screen.queryByRole('region', { name: '提醒' })).toBeNull();
    expect(document.body.textContent).not.toContain('当日无提醒事项');
  });

  it('three reminders keep one list in time order', async () => {
    await draw({ reminders: [reminder(1, true), reminder(2, false), reminder(3, false)] });
    expect(within(sec('提醒')).queryByRole('button', { name: /^已提醒/ })).toBeNull();
    expect(sec('提醒').textContent).toMatch(/提醒 1.*已提醒.*提醒 2.*提醒 3/);
  });
});

describe('总览 readouts', () => {
  it('six tiles, each a faint number behind its figure; an anomaly is marked; no 7-day comparison here', async () => {
    const bridge = await draw({});
    expect(bridge.items.done.avg7).not.toBeNull();
    const tiles = within(screen.getByRole('list', { name: '读数' })).getAllByRole('listitem');
    expect(tiles).toHaveLength(6);
    expect(tiles.map((x) => x.querySelector('[aria-hidden="true"]')?.textContent)).toEqual(['01', '02', '03', '04', '05', '06']);
    expect(screen.getByRole('list', { name: '读数' }).textContent).not.toMatch(/近 7 日均值/);
    expect(tiles.some((x) => x.hasAttribute('data-err'))).toBe(bridge.items.err.today > 0);
  });
});
