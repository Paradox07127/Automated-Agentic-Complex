import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { ToastHost } from '../../src/shell/toast';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';

function mount(hash: string) {
  window.location.hash = `#/diag?${hash}`;
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&${hash}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.useRealTimers();
});

describe('diag screen recording', () => {
  const answer = (perms: Record<string, string>) => {
    const fake = window.agenticComplex!;
    const status = vi.fn(async () => perms);
    window.agenticComplex = { ...fake, permissions: { ...fake.permissions, status: status as unknown as typeof fake.permissions.status } };
    return status;
  };

  it('a shell that has no screen recording permission (Windows) shows no 屏幕录制未授权', async () => {
    const status = answer({ microphone: 'granted', notifications: 'granted' });
    mount('tab=overview');
    await waitFor(() => expect(status).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')).not.toBeNull());
    await act(async () => {});
    expect(screen.queryByText(/屏幕录制未授权/)).toBeNull();
  });
});

describe('diag restart', () => {
  let sup: Record<'agentd' | 'avatar', ProcessState>;
  let restarts: string[];
  let reads: number;
  let push: (e: StreamEvent) => void;
  let reopened: () => void;
  beforeEach(() => {
    sup = { agentd: { state: 'running', pid: 100 }, avatar: { state: 'running', pid: 200 } };
    restarts = [];
    reads = 0;
    push = () => {};
    const fake = window.agenticComplex!;
    window.agenticComplex = {
      ...fake,
      supervisor: { ...fake.supervisor, state: async () => ((reads += 1), sup), restart: async (t) => void restarts.push(t) },
      diag: { subscribe: (on, again) => ((push = on), (reopened = again ?? (() => {})), () => void (push = () => {})) },
    };
  });
  const menu = async (item: string, confirm: string) => {
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
    const dialog = screen.getByRole('dialog');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: confirm })));
  };

  it('a dispatched restart stays 正在重启 until supervisor.state shows new pids; 全部重启 names no Companion; a second restart meanwhile is not sent', async () => {
    mount('tab=proc');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')?.textContent).toContain('pid 100'));
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '全部重启…' }));
    expect(screen.getByRole('dialog').textContent).not.toContain('Companion');
    const before = reads;
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重启' })));
    expect(restarts).toEqual(['all']);
    // The shell answered and supervisor.state was read again, still with the old pids.
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await act(async () => {});
    expect(document.body.textContent).not.toContain('已重启');
    expect(document.body.textContent).not.toContain('Companion');
    expect(screen.getAllByText('◌ 正在重启…')).toHaveLength(2);
    await menu('重启后台服务', '重启后台服务');
    expect(restarts).toEqual(['all']);
    sup = { agentd: { state: 'running', pid: 101 }, avatar: { state: 'running', pid: 201 } };
    act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
    await waitFor(() => expect(screen.getAllByText(/^✓ 已重启 │ /)).toHaveLength(2));
    expect(screen.getByText('已全部重启：后台服务、角色')).toBeTruthy();
  });

  it('an agentd that comes back failed is 重启失败, not 已重启', async () => {
    mount('tab=proc');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')?.textContent).toContain('pid 100'));
    await menu('重启后台服务', '重启后台服务');
    expect(restarts).toEqual(['agentd']);
    sup = { ...sup, agentd: { state: 'failed(exit 3)', pid: null } };
    act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
    await waitFor(() => expect(screen.getByText('■ 重启失败')).toBeTruthy());
    expect(document.body.textContent).not.toContain('已重启');
    expect(screen.getByText('后台服务未能重新启动')).toBeTruthy();
  });

  it('全部重启 and a process row ask first, and a process that is restarting is not restarted again', async () => {
    mount('tab=proc');
    render(<ToastHost />);
    const row = () => within(document.querySelector<HTMLElement>('[data-nav-target="proc-agentd"]')!);
    await waitFor(() => expect(row().getByRole('button', { name: '重启' })).toBeTruthy());
    fireEvent.click(row().getByRole('button', { name: '重启' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(restarts).toEqual([]);
    fireEvent.click(row().getByRole('button', { name: '重启' }));
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重启后台服务' })));
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '全部重启…' }));
    expect(restarts).toEqual(['agentd']);
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重启' })));
    expect(restarts).toEqual(['agentd']);
    await screen.findByText('后台服务正在重启');
  });

  it('shows the state the stream sends, reads all again after a gap or a reconnect, and stops while paused', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const state = (phase: string | null) => act(async () => push({ event: 'state', id: 'b', data: JSON.stringify({ ...DIAG_STATE, turn: { ...DIAG_STATE.turn, phase } }) } as StreamEvent));
    /** `then` reads the turns again, which no stream event carries. */
    const rereads = async (then: () => void) => {
      request.mockClear();
      await act(async () => then());
      await waitFor(() => expect(request.mock.calls.map(([, path]) => path.split('?')[0])).toContain('/trace/turns'));
    };
    mount('tab=state');
    await screen.findByRole('region', { name: '状态' });
    await state('ended');
    await screen.findByText('上一轮已结束');
    await rereads(() => push({ event: 'gap', id: null, data: '{}' }));
    await rereads(() => reopened());
    await state('ended');
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    await state('thinking');
    expect(screen.getByText('上一轮已结束')).toBeTruthy();
    await rereads(() => fireEvent.click(screen.getByRole('button', { name: '继续' })));
  });
});
