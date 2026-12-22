import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, SettingsChange } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Processes } from '../../src/pages/diag/Processes';
import { cpuText, memText } from '../../src/pages/diag/procText';
import { SettingsPage } from '../../src/pages/settings/Page';
import { issuesOf, processesOf } from '../../src/pages/diag/status';
import type { WireCapabilities } from '../../src/pages/diag/wire';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

function client() {
  return createQueryClient();
}

async function mountPage(component: () => ReactNode, search: string) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('diag processes', () => {
  it('maps supervisor CPU and memory onto the rows and shows them as numbers', () => {
    const rows = processesOf(
      { agentd: { state: 'running', pid: 1, cpuPercent: 3.42, memoryMB: 168.4 }, avatar: { state: 'running', pid: 2, cpuPercent: null, memoryMB: 1210 } },
      'connected',
    );
    expect(rows.map((r) => [r.key, r.cpu_percent, r.memory_mb])).toEqual([
      ['agentd', 3.42, 168.4],
      ['avatar', null, 1210],
    ]);
    expect([cpuText(3.42), cpuText(21.6), cpuText(null)]).toEqual(['3.42%', '21.6%', '—']);
    expect([memText(168.4), memText(1210), memText(null)]).toEqual(['168 MB', '1.2 GB', '—']);
    const { container } = render(
      <Processes rows={rows} error={null} onRetry={() => {}} samples={[]} now={0} metric="cpu" onMetric={() => {}} uptime={{}} agentdGone={false} actions={{}} highlight={null} onRestart={() => {}} onLogs={() => {}} onService={() => {}} />,
    );
    const row = (key: string) => container.querySelector(`[data-nav-target="proc-${key}"]`)?.textContent;
    expect(row('agentd')).toMatch(/3\.42\s*%/);
    expect(row('agentd')).toContain('pid 1');
    expect(row('avatar')).toMatch(/1\.2\s*GB/);
  });
});

describe('diag issues', () => {
  it('a compatible API with no address says so, not 其他原因', () => {
    const [issue] = issuesOf({ items: { generation: { state: 'unavailable', reason: 'llm_service_off' } } } as unknown as WireCapabilities);
    expect(issue?.detail).toBe('尚未填写自建模型接口（兼容 API）的服务地址');
  });

  it('a voice the speech service refused or dropped says why, not 其他原因', () => {
    const detail = (reason: string) => issuesOf({ items: { voice: { state: 'degraded', reason } } } as unknown as WireCapabilities)[0]?.detail;
    expect(detail('http_401')).toBe('语音合成服务拒绝了密钥，请检查 API 密钥');
    expect(detail('http_503')).toBe('语音合成服务暂时不可用，请稍后再试');
    expect(detail('connection_lost')).toBe('与语音合成服务的连接已断开，下一句会自动重试');
  });
});

describe('settings.onChange', () => {
  function installPush(): { bridge: AgenticComplexBridge; push: () => (c: SettingsChange) => void } {
    const fake = createFakeBridge({ surface: 'main', still: true });
    let push: (c: SettingsChange) => void = () => {};
    const bridge: AgenticComplexBridge = { ...fake, settings: { ...fake.settings, onChange: (cb) => ((push = cb), () => (push = () => {})) } };
    window.agenticComplex = bridge;
    return { bridge, push: () => push };
  }

  it('the settings page reads the native values again on a change pushed by the shell', async () => {
    const { bridge, push } = installPush();
    const read = vi.spyOn(bridge.settings, 'read');
    await mountPage(SettingsPage, '');
    await waitFor(() => expect(read).toHaveBeenCalled());
    const before = read.mock.calls.length;
    await act(async () => push()({ ids: ['beh.stay'] }));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
  });
});
