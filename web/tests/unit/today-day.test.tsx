// 今天：今日时间线（合并、上限、来源图标、页内片段详情，在每日简报 › 时间）、今日一句，以及工作记忆（L1 / L3）优先、读不到时回退。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { FACTS_KEY, readMemory } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { RUNTIME_KEY } from '../../src/data/runtime';
import type { WireRuntimePublic } from '../../src/domain';
import { at } from '../../src/mock/fixtures';
import { E1, E3 } from '../../src/mock/fixtures/ids';
import { WIRE_EPISODES } from '../../src/mock/fixtures/wire/memory';
import memoryDays from '../../../protocol/C6-agentd-api/fixtures/memory-days.json';
import memorySessions from '../../../protocol/C6-agentd-api/fixtures/memory-sessions.json';
import { DayTimeline } from '../../src/pages/overview/DayTimeline';
import { dayKey } from '../../src/domain/time';
import { clock } from '../../src/pages/overview/load';
import { OverviewPage } from '../../src/pages/overview/Page';
import { timelineFromDay, timelineFromL1, type TimelineEntry } from '../../src/pages/overview/today';
import type { Session } from '../../src/domain';
import type { DayEpisode } from '../../src/pages/overview/loadBrief';
import { setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';
import { createFakeBridge } from '../../src/bridge/fake';
import { ITEM_ORDER, type BriefDay } from '../../src/pages/overview/briefDay';
import { DetailTab } from '../../src/pages/overview/DetailTab';

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  pluginsOn();
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
  pluginsReset();
});

function mount(search = '', Page = OverviewPage, client = createQueryClient()) {
  const root = createRootRoute({
    component: () => (
      <>
        <Page />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

/** 每日简报 › 时间, under the hour chart. */
async function timeline(search = '') {
  mount(`&tab=tm${search}`);
  return screen.findByRole('region', { name: '今日时间线' }, { timeout: 3000 });
}
const L1 = memorySessions.sessions[0]!;
const L3 = memoryDays.days[0]!;

/** 113 episodes from 08:00, three minutes each; every third one repeats the app before it. */
const EPS: DayEpisode[] = Array.from({ length: 113 }, (_, i) => ({
  id: String(i + 1),
  t0: at(8, 0) + i * 180_000,
  t1: at(8, 0) + i * 180_000 + 170_000,
  app: ['Xcode', 'Safari', 'Safari', 'Terminal'][i % 4]!,
  title: `第 ${i + 1} 段`,
}));

describe('今天: timeline', () => {
  it('a session the ledger lists under two projects (a worktree and its checkout) is one entry over both spans', () => {
    const sess = (started_at: number, ended_at: number | null) => ({ session_id: '4e481841-8e5d-451e-9894-66354085e863', started_at, ended_at,
      agents_done: 0, agents_failed: 0, last_gate: null, guard_blocks: 0 });
    const t0 = at(9, 0) / 1000;
    const segments = { date: '2026-11-23', projects: [
      { project: '/r', name: 'r', sessions: [sess(t0, t0 + 600)], own: [] },
      { project: '/r/.claude/worktrees/w', name: 'w', sessions: [sess(t0 + 300, t0 + 1200)], own: [] },
    ] };
    const entries = timelineFromDay([], segments, [], [], at(14, 0)).filter((e) => e.origin === 'segment');
    expect(entries.map((e) => [e.id, e.t0, e.t1])).toEqual([['seg:4e481841-8e5d-451e-9894-66354085e863', t0 * 1000, (t0 + 1200) * 1000]]);
  });

  it('a coding session the registry lists opens its terminal; one it does not list opens nothing, never a task id', () => {
    const sess = (session_id: string) => ({ session_id, started_at: at(9, 0) / 1000, ended_at: at(9, 10) / 1000, agents_done: 0, agents_failed: 0, last_gate: null, guard_blocks: 0 });
    const listed = 'aaaaaaaa-0000-4000-8000-000000000001';
    const unlisted = 'bbbbbbbb-0000-4000-8000-000000000002';
    const segments = { date: '2026-11-23', projects: [{ project: '/r', name: 'r', sessions: [sess(listed), sess(unlisted)], own: [] }] };
    const reg: Session = { id: `claude:${listed}`, task_id: 'ext:1', kind: 'ext', own: false, target: 'claude', display_session: null, agent: 'Claude Code', title: '修登录', state: 'idle', since: 0, cwd: '/r' };
    const entries = timelineFromDay([], segments, [], [reg], at(14, 0));
    expect(entries.find((e) => e.id === `seg:${listed}`)!.open).toEqual({ session: reg });
    expect(entries.find((e) => e.id === `seg:${unlisted}`)!.open).toEqual({});
  });

  it('an entry that opens nothing is a dimmed row that says why; one with a session jumps to its terminal', () => {
    const jump = vi.fn();
    const onOpen = vi.fn();
    const reg = { id: 'claude:x' } as Session;
    const entries: TimelineEntry[] = [
      { id: 'seg:a', t0: at(9, 0), t1: at(9, 10), title: '没登记的会话', source: 'claude', taskId: null, open: {}, origin: 'segment' },
      { id: 'seg:b', t0: at(10, 0), t1: at(10, 10), title: '登记过的会话', source: 'claude', taskId: null, open: { session: reg }, origin: 'segment' },
    ];
    render(
      <QueryClientProvider client={createQueryClient()}>
        <DayTimeline q={{ status: 'success', data: entries }} summaries={[]} now={at(14, 0)} onOpen={(e) => (e.open.session ? jump(e.open.session) : onOpen(e))} />
      </QueryClientProvider>,
    );
    const dead = document.querySelector<HTMLElement>('[data-entry="seg:a"]')!;
    expect(dead.getAttribute('aria-disabled')).toBe('true');
    expect(dead.textContent).toContain('未登记的会话，找不到它的终端');
    fireEvent.click(dead);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector<HTMLElement>('[data-entry="seg:b"]')!);
    expect(jump).toHaveBeenCalledWith(reg);
  });

  it('113 episodes merge same-app neighbours and show at most 30 rows, each with a time and a source icon', () => {
    const entries = timelineFromDay(EPS, null, [], [], at(14, 32));
    expect(entries.length).toBeLessThan(113);
    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <DayTimeline q={{ status: 'success', data: entries }} summaries={[]} now={at(14, 32)} onOpen={() => {}} />
      </QueryClientProvider>,
    );
    const rows = document.querySelectorAll('[data-entry]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(30);
    for (const r of rows) {
      expect(r.textContent).toMatch(/\d\d:\d\d–\d\d:\d\d/);
      expect(r.querySelector('svg[data-icon]:not([data-icon="chev"])')).not.toBeNull();
    }
    expect(screen.getByRole('button', { name: /展开全部/ })).toBeTruthy();
  });

  it('a click on an activity entry opens its EpisodeDetail on the trace page', async () => {
    const sec = await timeline('&demo=absent');
    const row = await waitFor(() => {
      const r = sec.querySelector<HTMLElement>('[data-entry][data-source="app"]');
      expect(r).not.toBeNull();
      return r!;
    }, { timeout: 3000 });
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    await within(sheet).findByText('删除片段', undefined, { timeout: 3000 });
  });

  it('#/overview?ep=<id> opens that episode’s detail directly', async () => {
    const e = WIRE_EPISODES[2]!;
    mount(`&ep=${e.id}`);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    await within(sheet).findByText(e.title, undefined, { timeout: 3000 });
    expect(within(sheet).getByText('删除片段')).toBeTruthy();
  });

  it('the episode detail lists no memories from a cached read once AI 对话 is off', async () => {
    const client = createQueryClient();
    client.setQueryData(FACTS_KEY, await readMemory(Date.now()));
    setPlugins({ 'plugins.light_ai': false });
    mount(`&ep=${E3}`, OverviewPage, client);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    await within(sheet).findByText('删除片段', undefined, { timeout: 3000 });
    expect(within(sheet).getByText('未生成记忆')).toBeTruthy();
  });

  it('the episode detail deletes after a confirm and excludes its main app through /blacklist', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    // the writes are answered here so the mock modules keep the episode and the blacklist for the next case
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
      if (method === 'DELETE') return Promise.resolve({ status: 200, body: { deleted: 1, facts: 0 } });
      if (method === 'POST' && path === '/blacklist') return Promise.resolve({ status: 200, body: { added: true, deleted: { events: 0, context: 0, observations: 0 } } });
      return read(method as 'GET', path, body);
    }) as typeof bridge.agentd.request);
    const sent = (method: string, prefix: string) => spy.mock.calls.filter(([m, p]) => m === method && p.startsWith(prefix));
    mount(`&ep=${E3}`);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    fireEvent.click(await within(sheet).findByRole('button', { name: '删除片段' }, { timeout: 3000 }));
    const dlg = await screen.findByRole('dialog', { name: /删除片段「排查 HostLink 断线」/ });
    fireEvent.click(within(dlg).getByRole('button', { name: '删除片段' }));
    await waitFor(() => expect(sent('DELETE', '/episodes/').map(([, p]) => p)).toEqual([`/episodes/${E3}`]));

    cleanup();
    mount(`&ep=${E1}`);
    const sheet2 = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    fireEvent.click(await within(sheet2).findByRole('button', { name: /排除 Xcode/ }, { timeout: 3000 }));
    const ask = await screen.findByRole('dialog', { name: '排除 Xcode？' });
    fireEvent.click(within(ask).getByRole('button', { name: '排除此应用' }));
    await waitFor(() => expect(sent('POST', '/blacklist').map(([, , b]) => b)).toEqual([{ field: 'app_names', value: 'Xcode', delete_existing: false }]));
  });
});

describe('今天: 今日一句', () => {
  it('without a day summary 今日一句 carries today’s counts; with one it carries its headline', async () => {
    mount();
    const local = await screen.findByRole('region', { name: '今日摘要' }, { timeout: 3000 });
    await waitFor(() => expect(local.textContent).toMatch(/个智能体会话/), { timeout: 3000 });
    expect(local.textContent).toMatch(/^今日摘要今日数据汇总，非角色生成日报/);
    cleanup();
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'GET' && path.startsWith('/memory/days?')
        ? Promise.resolve({ status: 200, body: { days: [{ ...L3, date: dayKey(clock()) }] } })
        : request(method as never, path, body)) as typeof request);
    mount();
    const l3 = await screen.findByRole('region', { name: '今日摘要' }, { timeout: 3000 });
    await waitFor(() => expect(l3.textContent).toBe(`今日摘要${L3.headline}`), { timeout: 3000 });
  });
});

describe('今天: 今日一句 without the coding-sessions plug-in', () => {
  it('leaves the coding part out instead of saying there are no sessions', async () => {
    setPlugins({ 'plugins.coding_sessions': false });
    mount();
    const line = await screen.findByRole('region', { name: '今日摘要' }, { timeout: 3000 });
    await waitFor(() => expect(line.textContent).toBe('今日摘要当日尚无日报'), { timeout: 3000 });
    expect(line.textContent).not.toMatch(/智能体会话/);
  });
});

describe('今天: work memory first, today’s reads when it is absent', () => {
  it('keeps project inferences out of Today without requesting the project list', async () => {
    const request = vi.spyOn(getBridge().agentd, 'request');
    mount();
    const line = await screen.findByRole('region', { name: '今日摘要' }, { timeout: 3000 });
    await waitFor(() => expect(line.textContent).toMatch(/个智能体会话/), { timeout: 3000 });
    expect(screen.queryByRole('region', { name: '当前任务' })).toBeNull();
    expect(request.mock.calls.some(([, path]) => path.startsWith('/memory/tasks'))).toBe(false);
  });

  it('on a day with session summaries the timeline lists them, and one opens 做了什么 / 结果', async () => {
    // Today here has the fixture's sessions.
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'GET' && path.startsWith('/memory/sessions?')
        ? Promise.resolve({ status: 200, body: { day: new URLSearchParams(path.split('?')[1]).get('day'), sessions: memorySessions.sessions } })
        : request(method as never, path, body)) as typeof request);
    const sec = await timeline();
    const row = await within(sec).findByRole('button', { name: new RegExp(L1.title) }, { timeout: 3000 });
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog', { name: L1.title }, { timeout: 3000 });
    expect(sheet.textContent).toContain('执行内容');
    expect(sheet.textContent).toContain(L1.did[0]!.text);
    expect(sheet.textContent).toContain('结果');
    expect(sheet.textContent).toContain(L1.outcome);
  });

  it('#/overview?tab=tm&sum=<id> opens that session summary directly', async () => {
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'GET' && path.startsWith('/memory/sessions?')
        ? Promise.resolve({ status: 200, body: { day: new URLSearchParams(path.split('?')[1]).get('day'), sessions: memorySessions.sessions } })
        : request(method as never, path, body)) as typeof request);
    mount(`&tab=tm&sum=${L1.id}`);
    const sheet = await screen.findByRole('dialog', { name: L1.title }, { timeout: 3000 });
    expect(sheet.textContent).toContain(L1.outcome);
  });

  it('&sum=<id> opens that session summary with Screen Awareness off, when the Time tab is not shown', async () => {
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) => {
      if (method === 'GET' && path.startsWith('/memory/sessions?'))
        return { status: 200, body: { day: new URLSearchParams(path.split('?')[1]).get('day'), sessions: memorySessions.sessions } };
      const res = await request(method as never, path, body);
      if (method === 'GET' && path.startsWith('/brief/day?')) {
        const day = res.body as BriefDay;
        return { ...res, body: { ...day, focus: { ...day.focus, enabled: false } } };
      }
      return res;
    }) as typeof request);
    mount(`&tab=tm&sum=${L1.id}`);
    const sheet = await screen.findByRole('dialog', { name: L1.title }, { timeout: 3000 });
    expect(sheet.textContent).toContain(L1.outcome);
    expect(screen.queryByRole('tab', { name: '时间' })).toBeNull();
  });

  it('&date=<older than the retention window>&sum=<id> reads that day and opens its summary', async () => {
    const old = dayKey(clock() - 8 * 86_400_000);
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    // The retention is known before the first render, so the date is bounded by 7d from the start.
    const client = createQueryClient();
    const runtime = (await request<WireRuntimePublic>('GET', '/character/runtime')).body!;
    client.setQueryData(RUNTIME_KEY, { ...runtime, history_retention: '7d' });
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
      if (method === 'GET' && path === '/character/runtime')
        return Promise.resolve({ status: 200, body: { ...runtime, history_retention: '7d' } });
      if (method === 'GET' && path.startsWith('/memory/sessions?')) {
        const day = new URLSearchParams(path.split('?')[1]).get('day');
        return Promise.resolve({ status: 200, body: { day, sessions: day === old ? memorySessions.sessions : [] } });
      }
      return request(method as never, path, body);
    }) as typeof request);
    mount(`&tab=tm&date=${old}&sum=${L1.id}`, OverviewPage, client);
    const sheet = await screen.findByRole('dialog', { name: L1.title }, { timeout: 3000 });
    expect(sheet.textContent).toContain(L1.outcome);
  });

  /** A client that already holds the runtime with `retention`, which agentd also answers. */
  async function retained(retention: string) {
    const request = getBridge().agentd.request.bind(getBridge().agentd);
    const runtime = (await request<WireRuntimePublic>('GET', '/character/runtime')).body!;
    const client = createQueryClient();
    client.setQueryData(RUNTIME_KEY, { ...runtime, history_retention: retention });
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'GET' && path === '/character/runtime'
        ? Promise.resolve({ status: 200, body: { ...runtime, history_retention: retention } })
        : request(method as never, path, body)) as typeof request);
    return client;
  }
  const prev = () => screen.getByRole('button', { name: '前一日' });
  const prevOff = () => prev().getAttribute('aria-disabled') === 'true';

  it('allows stepping back beyond 6 days according to configured history_retention', async () => {
    mount('', OverviewPage, await retained('30d'));
    await screen.findByRole('button', { name: '前一日' });
    for (let i = 0; i < 10; i += 1) {
      expect(prevOff()).toBe(false);
      fireEvent.click(prev());
    }
    expect(prevOff()).toBe(false);
  });

  it('stops 前一日 on the 7th day back with a 7d history_retention', async () => {
    mount('', OverviewPage, await retained('7d'));
    await screen.findByRole('button', { name: '前一日' });
    for (let i = 0; i < 6; i += 1) {
      expect(prevOff()).toBe(false);
      fireEvent.click(prev());
    }
    expect(prevOff()).toBe(true);
  });
});

describe('timeline titles', () => {
  it('keep at most 24 characters, the ellipsis included, and leave a title of 24 as it is', () => {
    const row = (title: string) => ({ id: 's1', start: 1, end: 2, title, agent: 'codex', task_id: null }) as Parameters<typeof timelineFromL1>[0][number];
    const [cut] = timelineFromL1([row('一'.repeat(25))]);
    expect([...cut!.title]).toHaveLength(24);
    expect(cut!.title.endsWith('…')).toBe(true);
    expect(timelineFromL1([row('二'.repeat(24))])[0]!.title).toBe('二'.repeat(24));
  });
});

describe('disabled star and day pager give their reason', () => {
  const noop = async () => {};

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
  });

  describe('每日简报: shared components', () => {
    it('a star that cannot be added says why', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const day = (await bridge.agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;
      const pins = ITEM_ORDER.slice(0, 6);
      render(<DetailTab day={day} pins={pins} onPins={noop} go={noop} links={{}} />);
      const star = screen.getAllByRole('button', { name: /^添加至总览：/ })[0]!;
      expect(star.getAttribute('aria-disabled')).toBe('true');
      expect(document.getElementById(star.getAttribute('aria-describedby')!)?.textContent).toMatch(/6/);
    });
  });

  describe('每日简报: the day pager says why it stops', () => {
    beforeEach(() => {
      pluginsReset();
      pluginsOn('daily_brief');
      Element.prototype.scrollIntoView = vi.fn();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      pluginsReset();
    });

    it('后一天 on today is disabled with a reason', async () => {
      const root = createRootRoute({ component: OverviewPage });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      const next = await screen.findByRole('button', { name: '后一日' });
      await waitFor(() => expect(next.getAttribute('aria-disabled')).toBe('true'));
      expect(document.getElementById(next.getAttribute('aria-describedby')!)?.textContent).toContain('最新日期');
    });
  });
});
