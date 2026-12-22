// Diag wiring: what the page asks agentd and the bridge for, and how agentd's shapes reach the screen.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, HttpMethod, ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { isoToMs } from '../../src/domain';
import { TRACE_TURNS } from '../../src/mock/diag';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';
import { ToastHost } from '../../src/shell/toast';

type Call = [HttpMethod, string, unknown];

let calls: Call[];
let stream: { onEvent: (e: StreamEvent) => void; onReload: () => void } | null;
let actions: string[];
let restarts: string[];
let clipboard: string[];

function install(sup: Record<'agentd' | 'avatar', ProcessState> = { agentd: { state: 'running', pid: 4242 }, avatar: { state: 'running', pid: 4343 } }) {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const bridge: AgenticComplexBridge = {
    ...fake,
    app: { ...fake.app, action: async (name) => void actions.push(name) },
    agentd: { ...fake.agentd, request: (m, p, b) => (calls.push([m, p, b]), fake.agentd.request(m, p, b)) },
    diag: {
      subscribe: (onEvent, onReload) => {
        stream = { onEvent, onReload };
        return () => void (stream = null);
      },
    },
    supervisor: { ...fake.supervisor, state: async () => sup, restart: async (t) => void restarts.push(t) },
    clipboard: { writeText: async (t) => void clipboard.push(t) },
  };
  window.agenticComplex = bridge;
}

async function mount(search = '') {
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** A process row once the page has read supervisor.state. */
const procRow = (key: string) => waitFor(() => document.querySelector<HTMLElement>(`[data-nav-target="proc-${key}"]`) ?? Promise.reject(new Error(`no row ${key}`)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  calls = [];
  stream = null;
  actions = [];
  restarts = [];
  clipboard = [];
  install();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

describe('diag page', () => {
  it('pausing drops the diag subscription', async () => {
    await mount();
    await procRow('agentd');
    expect(stream).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    expect(stream).toBeNull();
    expect(screen.getByText(/已暂停/)).toBeTruthy();
  });

  it('继续 after a pause reads the turns and the approvals again: what happened meanwhile came on no stream', async () => {
    await mount('&tab=flow');
    const reads = (p: string) => calls.filter(([, path]) => path.startsWith(p)).length;
    await waitFor(() => expect(reads('/trace/turns?') > 0 && reads('/trace/decisions?') > 0).toBe(true));
    const before = [reads('/trace/turns?'), reads('/trace/decisions?')];
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect([reads('/trace/turns?'), reads('/trace/decisions?')]).toEqual(before.map((n) => n + 1)));
  });

  it('a failed turn whose events could not be read is not put on 模型, and the flow says it could not place it', async () => {
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request;
    window.agenticComplex = { ...bridge, agentd: { ...bridge.agentd, request: (m, p, b) => (/^\/trace\/turns\/[^?]+$/.test(p) ? (Promise.resolve({ status: 503, body: { error: 'trace_unavailable' } }) as never) : request(m, p, b)) } };
    await mount('&tab=flow');
    const model = await screen.findByRole('button', { name: /^模型 │/ });
    await waitFor(() => expect(screen.getByText(/轮失败的事件未能读取/)).toBeTruthy());
    expect(model.getAttribute('aria-label') ?? model.textContent).not.toMatch(/失败 1/);
  });

  it('switching to 近 7 天 keeps the last hour\'s flow while the week is read; approvals that cannot be read say so', async () => {
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request;
    let hold = false;
    window.agenticComplex = {
      ...bridge,
      agentd: {
        ...bridge.agentd,
        request: (m, p, b) =>
          p.startsWith('/trace/decisions?') ? (Promise.resolve({ status: 503, body: { error: 'trace_unavailable' } }) as never) : hold && p.startsWith('/trace/turns?') ? new Promise(() => {}) : request(m, p, b),
      },
    };
    await mount('&tab=flow');
    // Settled once the last hour's failed turn is placed on 模型.
    const label = (await screen.findByRole('button', { name: /^模型 │ .*近 1 小时 \d+ 次.*失败 1/ })).getAttribute('aria-label');
    hold = true;
    fireEvent.click(screen.getByRole('radio', { name: '7 天' }));
    await act(async () => {});
    expect(screen.queryByText('近 1 小时无对话轮次')).toBeNull();
    expect(screen.getByRole('button', { name: /^模型 │/ }).getAttribute('aria-label')).toBe(label);
    expect(screen.getByText(/审批与会话记录读取失败/)).toBeTruthy();
  });

  it('a re-read that fails after a good one keeps the shown counts and claims no unread approvals or failed-turn events', async () => {
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request;
    let broken = false;
    window.agenticComplex = {
      ...bridge,
      agentd: {
        ...bridge.agentd,
        request: (m, p, b) =>
          broken && (p.startsWith('/trace/decisions?') || /^\/trace\/turns\/[^?]+$/.test(p)) ? (calls.push([m, p, b]), Promise.resolve({ status: 503, body: { error: 'trace_unavailable' } }) as never) : request(m, p, b),
      },
    };
    await mount('&tab=flow');
    await screen.findByRole('button', { name: /^模型 │ .*失败 1/ });
    const reads = (re: RegExp) => calls.filter(([, path]) => re.test(path)).length;
    await waitFor(() => expect(reads(/^\/trace\/decisions\?/)).toBeGreaterThan(0));
    const before = [reads(/^\/trace\/decisions\?/), reads(/^\/trace\/turns\/[^?]+$/)];
    broken = true;
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(reads(/^\/trace\/decisions\?/) > before[0]! && reads(/^\/trace\/turns\/[^?]+$/) > before[1]!).toBe(true));
    await act(async () => {});
    expect(screen.queryByText(/审批与会话记录读取失败/)).toBeNull();
    expect(screen.queryByText(/轮失败的事件未能读取/)).toBeNull();
  });

  it('a 近 7 天 bar two days back opens a turn of that day, not the oldest of the last 24 h', async () => {
    await mount('&tab=flow');
    fireEvent.click(await screen.findByRole('radio', { name: '7 天' }));
    const day = new Date(NOW);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - 2);
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${day.getMonth() + 1}/${day.getDate()}，[1-9]`) }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/diag\?tab=turns&turn=/));
    const picked = TRACE_TURNS.find((r) => r.turn_id === new URLSearchParams(window.location.hash.split('?')[1]).get('turn'));
    expect(picked && isoToMs(picked.started_at) >= day.getTime() && isoToMs(picked.started_at) < next.getTime()).toBe(true);
  });

  it('copies diagnostics through app.action, not the clipboard, and restarts through supervisor.restart', async () => {
    await mount('&tab=proc');
    const row = await procRow('avatar');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' })));
    expect(actions).toEqual(['copy_diagnostics']);
    expect(clipboard).toEqual([]);
    fireEvent.click(within(row).getByRole('button', { name: '重启' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重启角色画面' })));
    expect(restarts).toEqual(['avatar']);
    // 日志 opens that process's source on 诊断 › 日志; 在 Finder 中显示 lives only there.
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '日志' })));
    expect(actions).toEqual(['copy_diagnostics']);
    expect(window.location.hash).toMatch(/^#\/diag\?tab=logs&src=avatar/);
  });

  it('a copy the shell cannot do says what every other 复制诊断信息 entry says', async () => {
    const bridge = window.agenticComplex!;
    window.agenticComplex = { ...bridge, app: { ...bridge.app, action: () => Promise.reject({ code: 'not_implemented', detail: 'copy_diagnostics' }) } };
    await mount('&tab=proc');
    render(<ToastHost />);
    await procRow('avatar');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' })));
    expect(await screen.findByText('当前环境暂不支持复制诊断信息')).toBeTruthy();
  });
});
