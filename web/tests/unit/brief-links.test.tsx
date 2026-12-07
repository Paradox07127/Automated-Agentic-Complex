// 每日简报: a readout opens what it counts — 出错 lists the day's errors in a sheet, a category opens its page or tab.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireBriefError } from '../../src/domain/wire';
import { NOW } from '../../src/mock/fixtures';
import { DEFAULT_PINS, type BriefDay } from '../../src/pages/overview/briefDay';
import { DetailTab } from '../../src/pages/overview/DetailTab';
import { OverviewPage } from '../../src/pages/overview/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsOn();
  Element.prototype.scrollIntoView = vi.fn();
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  sessionStorage.clear();
});

/** Mounts the page with the fake bridge's reads answered: they settle on promises and react-query's zero-delay timers, which a fake clock runs at once. */
async function mount() {
  const root = createRootRoute({ component: OverviewPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
  } finally {
    vi.useRealTimers();
  }
  return router;
}

const band = () => within(screen.getByRole('list', { name: '读数' }));

const sec = (h: number, m: number) => new Date(NOW).setHours(h, m, 0, 0) / 1000;
const NO_IDS = { task_id: null, run_id: null, turn_id: null, trace_id: null, session_id: null };
/** Today's `/brief/day` errors, oldest first as agentd sends them. */
const ERRORS: WireBriefError[] = [
  { ...NO_IDS, kind: 'task', id: 't-led-1', at: sec(9, 5), title: '整理 11 月发票', reason: 'verify_failed', task_id: 't-led-1', run_id: 'run-1' },
  { ...NO_IDS, kind: 'turn', id: 'turn-9', at: sec(11, 30), title: null, reason: 'timeout', turn_id: 'turn-9', trace_id: 'trace-9' },
  { ...NO_IDS, kind: 'session', id: 'claude:s1', at: sec(12, 40), title: null, reason: 'error', session_id: 'claude:s1' },
  { ...NO_IDS, kind: 'run', id: 'run-2', at: sec(13, 10), title: '下载资源索引', reason: 'network', task_id: 't-led-2', run_id: 'run-2', trace_id: 'trace-2' },
];

/** The mock day answers with `errors` and the 出错 count that goes with them. */
function withErrors(errors: WireBriefError[]) {
  const agentd = getBridge().agentd;
  const request = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => {
    const r = await request<BriefDay>(method, path, body);
    if (!path.startsWith('/brief/day') || !r.body) return r as never;
    return { ...r, body: { ...r.body, items: { ...r.body.items, err: { ...r.body.items.err, today: errors.length } }, errors } } as never;
  });
}

describe('总览 readouts open what they count', () => {
  it('出错 lists exactly the day’s /brief/day errors, newest first; each opens its task or turn, a run also its trace', async () => {
    withErrors(ERRORS);
    await mount();
    fireEvent.click(band().getByRole('button', { name: /^异常 4，/ }));
    const sheet = await screen.findByRole('dialog', { name: '异常记录' });
    await waitFor(() => expect(sheet.querySelectorAll('[data-err]')).toHaveLength(4));
    const rows = [...sheet.querySelectorAll<HTMLElement>('[data-err]')];
    expect(rows.map((r) => r.textContent)).toEqual([
      '下载资源索引13:10 │ 角色进程 │ network',
      '智能体会话出错12:40 │ 智能体会话 │ error',
      '该轮对话未能完成11:30 │ 对话 │ timeout',
      '整理 11 月发票09:05 │ 任务 │ verify_failed',
    ]);
    expect(rows[1]!.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(rows[3]!);
    expect(window.location.hash).toMatch(/^#\/tasks\?sel=task(:|%3A)t-led-1(&|$)/);
    fireEvent.click(rows[2]!);
    expect(window.location.hash).toBe('#/diag?tab=turns&turn=trace-9');
    fireEvent.click(rows[0]!);
    expect(window.location.hash).toMatch(/^#\/tasks\?sel=task(:|%3A)t-led-2(&|$)/);
    fireEvent.click(within(sheet).getByRole('button', { name: '对话轮次 ›' }));
    expect(window.location.hash).toBe('#/diag?tab=turns&turn=trace-2');
  });

  it('a day without errors says so', async () => {
    withErrors([]);
    await mount();
    fireEvent.click(band().getByRole('button', { name: /^异常 0，/ }));
    const sheet = await screen.findByRole('dialog', { name: '异常记录' });
    expect(await within(sheet).findByText('今日无异常记录')).toBeTruthy();
  });

  it('任务完成 opens the tasks page on 已完成', async () => {
    await mount();
    fireEvent.click(band().getByRole('button', { name: /^已完成任务 \d+，/ }));
    expect(window.location.hash).toMatch(/^#\/tasks\?tab=done/);
  });

  it('模型花费 opens 诊断 › 链路 at the model calls', async () => {
    await mount();
    fireEvent.click(band().getByRole('button', { name: /^模型用量费用（按记账日） / }));
    expect(window.location.hash).toMatch(/^#\/diag\?tab=flow&item=usage/);
  });

  it('主动发言 opens the brief’s character tab', async () => {
    const router = await mount();
    fireEvent.click(band().getByRole('button', { name: /^主动发言 \d+ 次，/ }));
    await waitFor(() => expect((router.state.location.search as Record<string, unknown>).tab).toBe('char'));
  });

  it('hides 诊断 jump links when 开发者模式 is off', async () => {
    setDevMode(false);
    try {
      withErrors(ERRORS);
      await mount();
      const b = band();
      expect(b.queryByRole('button', { name: /^模型用量费用（按记账日） / })).toBeNull();
      expect(b.getByText('模型用量费用（按记账日）')).toBeTruthy();
      fireEvent.click(b.getByRole('button', { name: /^异常 4，/ }));
      const sheet = await screen.findByRole('dialog', { name: '异常记录' });
      await waitFor(() => expect(sheet.querySelectorAll('[data-err]')).toHaveLength(4));
      const rows = [...sheet.querySelectorAll<HTMLElement>('[data-err]')];
      expect(rows[2]!.getAttribute('aria-disabled')).toBe('true');
      expect(within(sheet).queryByRole('button', { name: '对话轮次 ›' })).toBeNull();
    } finally {
      setDevMode(true);
    }
  });
});

describe('明细 rows open what they count', () => {
  it('an item name opens it through links; one without a list stays text', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const day = (await bridge.agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;
    const err = vi.fn();
    render(<DetailTab day={day} pins={DEFAULT_PINS} onPins={() => {}} go={() => {}} links={{ err: { open: err, to: '查看异常列表' } }} />);
    fireEvent.click(screen.getByRole('button', { name: /^异常 .*，查看异常列表$/ }));
    expect(err).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^截图 / })).toBeNull();
  });
});
