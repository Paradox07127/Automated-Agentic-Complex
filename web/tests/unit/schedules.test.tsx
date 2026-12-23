import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { atS, NOW } from '../../src/mock/fixtures';
import type { WireCommitment } from '../../src/pages/overview/wire';
import { reminderWhen } from '../../src/pages/tasks/reminders';
import { C1 } from '../../src/mock/fixtures/ids';
import { resetSchedules } from '../../src/mock/schedules';
import { fromSchedule, type WireSchedule } from '../../src/domain/schedules';
import schedulesSchema from '../../../protocol/C6-agentd-api/schemas/schedules.json';
import { TasksPage } from '../../src/pages/tasks/Page';
import { ScheduleDetail } from '../../src/pages/tasks/ScheduleDetail';
import { toolLabel, triggerText, useContextOptions, useScheduleWrites, type SchedulePayload } from '../../src/pages/tasks/schedules';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

function install() {
  resetSchedules();
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  return vi.spyOn(bridge.agentd, 'request');
}

type Spy = ReturnType<typeof install>;
const sent = (spy: Spy, method: string, path: string) => spy.mock.calls.filter(([m, p]) => m === method && p === path);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The page's floating actions, drawn in the page itself, not in the shell's bottom bar. */
const acts = () => document.querySelector<HTMLElement>('[data-tasks-bar]') ?? document.createElement('div');

function mountTasks(search = '', bottom: HTMLElement | null = null) {
  const root = createRootRoute({
    component: () => (
      <HeaderSlotContext.Provider value={bottom ? { right: null, action: null, bottom } : null}>
        <TasksPage />
        <ToastHost />
      </HeaderSlotContext.Provider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [`/tasks?still=1&tab=sched${search}`] }),
  });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe('tasks page 定时 tab', () => {
  beforeEach(() => pluginsOn('personal_agent'));
  afterEach(() => pluginsReset());
  const bar = () => document.body.appendChild(document.createElement('div'));
  const list = () => screen.findByRole('region', { name: '任务列表' });
  const detail = () => screen.getByRole('region', { name: '详情' });

  it('enables a proposal and switches an enabled schedule off via PUT /schedules/:id', async () => {
    const spy = install();
    mountTasks('&sel=schedule-2');
    await within(await list()).findByText('每周五整理周报');
    await act(async () => {
      fireEvent.click(await within(detail()).findByRole('button', { name: '启用' }));
    });
    await waitFor(() => expect(sent(spy, 'PUT', '/schedules/schedule-2')).toEqual([['PUT', '/schedules/schedule-2', { enabled: true }, undefined]]));
    fireEvent.click(within(await list()).getByRole('button', { name: /日报/ }));
    const onoff = await within(detail()).findByRole('switch', { name: '启用「日报」' });
    expect(onoff.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      fireEvent.click(onoff);
    });
    await waitFor(() => expect(sent(spy, 'PUT', '/schedules/schedule-1')).toEqual([['PUT', '/schedules/schedule-1', { enabled: false }, undefined]]));
  });

  it('holds the proposal enable key busy while its write is on the way, so a second click sends nothing', async () => {
    const spy = install();
    spy.mockRestore();
    const agentd = window.agenticComplex!.agentd;
    const read = agentd.request.bind(agentd);
    const held = vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => (method === 'PUT' ? new Promise(() => {}) : read(method as 'GET', path, body))) as typeof read);
    mountTasks('&sel=schedule-2');
    await within(await list()).findByText('每周五整理周报');
    const enable = await within(detail()).findByRole('button', { name: '启用' });
    await act(async () => {
      fireEvent.click(enable);
    });
    expect(enable.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      fireEvent.click(enable);
    });
    expect(sent(held, 'PUT', '/schedules/schedule-2')).toHaveLength(1);
  });

  it('edits trigger and instruction via PUT /schedules/:id', async () => {
    const spy = install();
    const bottom = bar();
    mountTasks('&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(await waitFor(() => within(acts()).getByRole('button', { name: '编辑' })));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    fireEvent.change(within(form).getByLabelText('执行指令'), { target: { value: '总结今日提交与未决问题' } });
    const hour19 = within(form).getByRole('spinbutton', { name: '时间 时' });
    fireEvent.paste(hour19, { clipboardData: { getData: () => '19:00' } });
    fireEvent.keyDown(hour19, { key: 'Enter' });
    fireEvent.click(within(form).getByRole('button', { name: '周六' }));
    await act(async () => {
      fireEvent.click(within(acts()).getByRole('button', { name: '保存' }));
    });
    await waitFor(() =>
      expect(sent(spy, 'PUT', '/schedules/schedule-1')).toEqual([
        [
          'PUT',
          '/schedules/schedule-1',
          {
            title: '日报',
            instruction: '总结今日提交与未决问题',
            trigger: { kind: 'daily', at: '19:00', weekdays: [1, 2, 3, 4, 5, 6] },
            scope_id: null,
            conversation_id: 'conversation-1',
          },
          undefined,
        ],
      ]),
    );
    expect(await within(detail()).findByText('总结今日提交与未决问题')).toBeTruthy();
    expect(within(detail()).getByText(/每周一、二、三、四、五、六 19:00/)).toBeTruthy();
    bottom.remove();
  });

  it('runs a schedule now via POST /schedules/:id/run; 删除 asks first, then DELETEs /schedules/:id', async () => {
    const spy = install();
    const bottom = bar();
    mountTasks('&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    await act(async () => {
      fireEvent.click(await waitFor(() => within(acts()).getByRole('button', { name: '立即运行' })));
    });
    await waitFor(() => expect(sent(spy, 'POST', '/schedules/schedule-1/run')).toHaveLength(1));
    fireEvent.click(within(acts()).getByRole('button', { name: '删除定时任务' }));
    const ask = await screen.findByRole('dialog', { name: '确认删除「日报」？' });
    expect(sent(spy, 'DELETE', '/schedules/schedule-1')).toHaveLength(0);
    await act(async () => {
      fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    });
    await waitFor(() => expect(sent(spy, 'DELETE', '/schedules/schedule-1')).toHaveLength(1));
    await waitFor(() => expect(within(screen.getByRole('region', { name: '任务列表' })).queryByText('日报')).toBeNull());
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
    expect(document.querySelector('[data-row][aria-pressed="true"]')).not.toBeNull();
    bottom.remove();
  });

  it('creates a schedule with the selected scope and conversation IDs', async () => {
    const spy = install();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const bottom = bar();
    mountTasks('', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: /新建定时任务/ }));
    const form = await screen.findByRole('form', { name: /新建/ });
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '晨间待办检查' } });
    fireEvent.change(within(form).getByLabelText('执行指令'), { target: { value: '梳理今日优先事项' } });
    const hour09 = within(form).getByRole('spinbutton', { name: '时间 时' });
    fireEvent.paste(hour09, { clipboardData: { getData: () => '09:30' } });
    fireEvent.keyDown(hour09, { key: 'Enter' });
    const scope = await within(form).findByRole('option', { name: '/Users/lin/Documents/周报' });
    fireEvent.change(within(form).getByLabelText('授权资料'), { target: { value: (scope as HTMLOptionElement).value } });
    fireEvent.change(within(form).getByLabelText('关联对话'), { target: { value: C1 } });
    await act(async () => {
      fireEvent.click(within(acts()).getByRole('button', { name: '保存定时' }));
    });
    await waitFor(() =>
      expect(sent(spy, 'POST', '/schedules')).toEqual([
        [
          'POST',
          '/schedules',
          {
            title: '晨间待办检查',
            instruction: '梳理今日优先事项',
            trigger: { kind: 'daily', at: '09:30', weekdays: [1, 2, 3, 4, 5] },
            scope_id: '5c0be1f2a3d4e5f60718293a4b5c6d7e',
            conversation_id: C1,
            enabled: true,
          },
          { 'Idempotency-Key': expect.any(String) },
        ],
      ]),
    );
    expect(await within(await list()).findByText('晨间待办检查')).toBeTruthy();
    bottom.remove();
  });

  it('moves the next run as soon as an arrow key changes the time, before the time is left', async () => {
    install();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const bottom = bar();
    mountTasks('', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: /新建定时任务/ }));
    const form = await screen.findByRole('form', { name: /新建/ });
    const hour = within(form).getByRole('spinbutton', { name: '时间 时' });
    const next = () => screen.getByText(/^下一次：/).textContent;
    const before = next();
    hour.focus();
    fireEvent.keyDown(hour, { key: 'ArrowUp' });
    expect(next()).not.toBe(before);
    bottom.remove();
  });

  it('sizes each segmented choice of the form to its words, so no label runs into the next', async () => {
    install();
    const bottom = bar();
    mountTasks('', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: /新建定时任务/ }));
    const form = await screen.findByRole('form', { name: /新建/ });
    const segs = within(form).getAllByRole('radiogroup');
    expect(segs.length).toBeGreaterThan(0);
    for (const s of segs) expect(s.style.width).toBe('auto');
    bottom.remove();
  });

  it('lists the reminders not yet due under 提醒 with their time; 取消 sends POST /commitments/:id/cancel and takes the row away', async () => {
    const spy = install();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    mountTasks();
    const reminders = await within(await list()).findByRole('group', { name: '提醒' });
    expect(within(reminders).getByText('交报销单')).toBeTruthy();
    expect(within(reminders).getByText('今天 15:00')).toBeTruthy();
    expect(within(reminders).getByText('给房东打电话')).toBeTruthy();
    // A daily one snoozed past its hour still repeats at that hour.
    expect(within(reminders).getByText('今天 14:45 · 每天 14:30')).toBeTruthy();
    // One that already went off is not listed.
    expect(within(reminders).queryByText('午餐')).toBeNull();
    await act(async () => {
      fireEvent.click(within(reminders).getByRole('button', { name: '取消提醒「交报销单」' }));
    });
    await waitFor(() => expect(sent(spy, 'POST', '/commitments/c0a1b2c3d4e5/cancel')).toEqual([['POST', '/commitments/c0a1b2c3d4e5/cancel', undefined, undefined]]));
    expect(await screen.findByText('已取消提醒「交报销单」')).toBeTruthy();
    await waitFor(() => expect(within(reminders).queryByText('交报销单')).toBeNull());
    expect(within(reminders).getByText('周会')).toBeTruthy();
  });

  it('says a reminder was not cancelled, and why, when it went off meanwhile', async () => {
    const spy = install();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const real = createFakeBridge({ surface: 'main', still: true }).agentd;
    spy.mockImplementation((method, path, ...rest) =>
      method === 'POST' && path === '/commitments/c0f6a7b8c9d0/cancel'
        ? Promise.resolve({ status: 409, body: { error: 'illegal_transition' }, error: { code: 'illegal_transition' } } as never)
        : real.request(method, path, ...rest));
    mountTasks();
    const reminders = await within(await list()).findByRole('group', { name: '提醒' });
    await act(async () => {
      fireEvent.click(within(reminders).getByRole('button', { name: '取消提醒「周会」' }));
    });
    expect(await screen.findByText('提醒「周会」没有取消：它已经到点、已被取消或已删除。列表已重新读取。')).toBeTruthy();
  });

  it('reads the reminders again on a commitment feed event: one set meanwhile shows, an armed one past its time does not', async () => {
    const spy = install();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const hear: Array<(e: StreamEvent) => void> = [];
    vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((e) => (hear.push(e), () => {}));
    const real = createFakeBridge({ surface: 'main', still: true }).agentd;
    const row = (id: string, text: string, due: number) => ({ id, text, due_at: due, state: 'armed', created_at: NOW / 1000, created_line: null, delivered_line: null, updated_at: NOW / 1000, revision: 1, repeat: null, series_at: null, trigger: null, seen_at: null, handled_at: null });
    let later: unknown[] | null = null;
    spy.mockImplementation((method, path, ...rest) =>
      method === 'GET' && path.startsWith('/commitments') && later ? Promise.resolve({ status: 200, body: { commitments: later } } as never) : real.request(method, path, ...rest));
    mountTasks();
    await within(await list()).findByRole('group', { name: '提醒' });
    later = [row('c9a8b7c6d5e4', '去开会', NOW / 1000 + 1800), row('c9a8b7c6d5e5', '喝水', NOW / 1000 - 60)];
    act(() => hear.forEach((h) => h({ event: 'commitment', id: null, data: JSON.stringify({ action: 'added' }) })));
    const reminders = await within(await list()).findByRole('group', { name: '提醒' });
    expect(await within(reminders).findByText('去开会', {}, { timeout: 3000 })).toBeTruthy();
    expect(within(reminders).queryByText('喝水')).toBeNull();
  });
});

const FIXTURE = schedulesSchema.examples[0]!.schedules[0] as WireSchedule;

describe('ScheduleDetail last run', () => {
  it('says how the last run ended beside its time', () => {
    const s = fromSchedule({ ...FIXTURE, last_run_at: Math.floor(NOW / 1000) - 60, last_job_id: 'job-7' });
    const noop = () => {};
    render(<ScheduleDetail s={s} now={NOW} scopes={[]} onRetry={noop} convTitle={() => null} onToggle={async () => null} onEdit={noop} onDecline={noop} onOpenJob={noop} onGoChat={noop} lastStatus="needs_review" />);
    expect(screen.getByText(/^上次/).closest('span')?.textContent).toContain('待复核');
  });
});

describe('reminderWhen', () => {
  it('a snoozed daily reminder names its next time and its series time, not the snooze time, as the repeat', () => {
    const c: WireCommitment = { id: 'c9a8b7c6d5e6', text: '喝水', due_at: atS(23, 15), series_at: atS(23, 0), state: 'armed', created_at: NOW / 1000, created_line: null, delivered_line: null, updated_at: NOW / 1000, revision: 2, repeat: 'daily', trigger: null, seen_at: null, handled_at: NOW / 1000 };
    const when = reminderWhen(c, NOW);
    expect(when.startsWith('今天 23:15')).toBe(true);
    expect(when).toContain('每天 23:00');
  });
});

describe('triggerText', () => {
  it('names "any coding tool" as the editor and the detail do', () => {
    expect(triggerText({ kind: 'session_done', target: null, project: null })).toBe(`${toolLabel(null)} 会话结束后`);
  });
});

describe('useContextOptions', () => {
  it('drops a scope from the choices once the page clock passes its expiry, without reading the scopes again', async () => {
    const spy = install();
    const scope = { scope_id: 's1', revoked: false, expires_at: NOW / 1000 + 60, roots: [{ path: '~/a' }], files: [], output: { path: '~/out' } };
    spy.mockImplementation(async (m, p) => (m === 'GET' && p === '/agent/scopes' ? { status: 200, body: { scopes: [scope] } } : { status: 200, body: { conversations: [] } }) as never);
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const client = createQueryClient();
    const { result, rerender } = renderHook(({ now }) => useContextOptions(true, now), {
      initialProps: { now: NOW },
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.data?.scopes?.map((s) => s.id)).toEqual(['s1']));
    rerender({ now: NOW + 61_000 });
    expect(result.current.data?.scopes).toEqual([]);
    expect(sent(spy, 'GET', '/agent/scopes')).toHaveLength(1);
  });
});

describe('useScheduleWrites save of a new schedule', () => {
  const body: SchedulePayload = {
    title: '晨间待办检查',
    instruction: '梳理今日优先事项',
    trigger: { kind: 'daily', at: '09:30', weekdays: [1, 2, 3, 4, 5] },
    scope_id: null,
    conversation_id: null,
  };
  const writes = () => {
    const client = createQueryClient();
    return renderHook(() => useScheduleWrites(() => {}), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    }).result.current;
  };
  const keys = (spy: Spy) => sent(spy, 'POST', '/schedules').map((c) => (c[3] as { 'Idempotency-Key': string } | undefined)?.['Idempotency-Key']);

  it('sends again with the same Idempotency-Key when agentd could not be reached', async () => {
    const spy = install();
    spy.mockResolvedValueOnce({ status: 0, body: null, error: { code: 'offline', detail: 'agentd is unreachable' } });
    const id = await writes().save(null, body);
    expect(id).toEqual(expect.any(String));
    const [first, second, ...rest] = keys(spy);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(rest).toEqual([]);
  });

  it('saves the same form again with the key of a save that failed, and a changed form with a new key', async () => {
    const spy = install();
    const save = writes().save;
    spy.mockResolvedValueOnce({ status: 500, body: { error: 'internal' }, error: { code: 'internal' } });
    expect(await save(null, body)).toBeNull();
    await save(null, body);
    spy.mockResolvedValueOnce({ status: 500, body: { error: 'internal' }, error: { code: 'internal' } });
    await save(null, body);
    await save(null, { ...body, title: '晚间回顾' });
    const [failed, retried, failedAgain, changed] = keys(spy);
    expect(retried).toBe(failed);
    expect(failedAgain).not.toBe(retried);
    expect(changed).not.toBe(failedAgain);
  });
});
