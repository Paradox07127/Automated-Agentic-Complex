// Diag wiring: what the page asks agentd and the bridge for, and how agentd's shapes reach the screen.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, HttpMethod, ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';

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

  it('copies diagnostics through app.action, not the clipboard, and restarts through supervisor.restart', async () => {
    await mount('&tab=proc');
    const row = await procRow('avatar');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' })));
    expect(actions).toEqual(['copy_diagnostics']);
    expect(clipboard).toEqual([]);
    fireEvent.click(within(row).getByRole('button', { name: '重启' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重启角色进程' })));
    expect(restarts).toEqual(['avatar']);
    // 日志 opens that process's source on 诊断 › 日志; 在 Finder 中显示 lives only there.
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '日志' })));
    expect(actions).toEqual(['copy_diagnostics']);
    expect(window.location.hash).toMatch(/^#\/diag\?tab=logs&src=avatar/);
  });
});
