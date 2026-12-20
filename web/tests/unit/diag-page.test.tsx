import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { setDevMode } from '../../src/shell/devMode';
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

describe('diag page', () => {
  it('with 开发者模式 off the page does not open: no tab is drawn and it goes to 主页', async () => {
    setDevMode(false);
    try {
      const root = createRootRoute({ component: DiagPage });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/diag?still=1&tab=state'] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(router.state.location.pathname).toBe('/home'));
      expect(screen.queryByRole('tablist', { name: '诊断页签' })).toBeNull();
    } finally {
      setDevMode(true);
    }
  });
});

describe('diag restart', () => {
  let sup: Record<'agentd' | 'avatar', ProcessState>;
  let restarts: string[];
  let reads: number;
  let push: (e: StreamEvent) => void;
  beforeEach(() => {
    sup = { agentd: { state: 'running', pid: 100 }, avatar: { state: 'running', pid: 200 } };
    restarts = [];
    reads = 0;
    push = () => {};
    const fake = window.agenticComplex!;
    window.agenticComplex = {
      ...fake,
      supervisor: { ...fake.supervisor, state: async () => ((reads += 1), sup), restart: async (t) => void restarts.push(t) },
      diag: { subscribe: (on) => ((push = on), () => {}) },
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
});
