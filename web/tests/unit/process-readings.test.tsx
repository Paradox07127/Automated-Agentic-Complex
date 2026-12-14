// Process CPU/memory and the shell's history of them, avatar.details, settings.onChange and the fake bridge's render readings.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AvatarDetails, AgenticComplexBridge, SettingsChange } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { HEALTH, RENDER_STATS } from '../../src/mock/fixtures';
import { detailRaw } from '../../src/pages/diag/avatarDetails';
import { DiagPage } from '../../src/pages/diag/Page';
import { Processes } from '../../src/pages/diag/Processes';
import { cpuText, memText } from '../../src/pages/diag/procText';
import { renderWhy } from '../../src/pages/diag/renderWhy';
import { Resources } from '../../src/pages/diag/Resources';
import { RenderGroup } from '../../src/pages/settings/groups/Character';
import { SettingsPage } from '../../src/pages/settings/Page';
import { processesOf } from '../../src/pages/diag/status';
import { useProcSamples } from '../../src/pages/diag/useProcSamples';

const SUSPENDED: AvatarDetails = {
  renderer: 'metal',
  build: '3f9c2a71d0b4e8c5',
  pipeline: {
    character: 'voice_a',
    appearance: 'default',
    fallbackRequested: 'summer',
    ssaa: 2,
    shadowResolution: 2048,
    outline: 'on',
    unsupported: ['ssaa'],
    fpsRequested: 60,
    fpsTarget: 60,
    suspended: 'screen_sleep',
    gpuAllocatedMB: 411.6,
    framesSubmitted: 9000,
    clip: null,
    error: 'shader cache miss',
  },
  placement: { x: 1520.4, y: 84, scale: 1.25 },
  livePose: true,
};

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
      <Processes rows={rows} error={null} onRetry={() => {}} samples={[]} now={0} metric="cpu" onMetric={() => {}} uptime={{}} agentdGone={false} actions={{}} highlight={null} onRestart={() => {}} onLogs={() => {}} />,
    );
    const row = (key: string) => container.querySelector(`[data-nav-target="proc-${key}"]`)?.textContent;
    expect(row('agentd')).toMatch(/3\.42\s*%/);
    expect(row('agentd')).toContain('pid 1');
    expect(row('avatar')).toMatch(/1\.2\s*GB/);
  });

  it('the samples start with the shell history from before the page opened', () => {
    const now = Date.now();
    const history = [
      { at: now - 20_000, cpuPercent: 3, memoryMB: 100 },
      { at: now - 10_000, cpuPercent: 5, memoryMB: 110 },
    ];
    const read = { data: { agentd: { state: 'running' as const, pid: 1, cpuPercent: 7, memoryMB: 120, history } }, dataUpdatedAt: now + 1, refetch: () => undefined };
    const { result } = renderHook(() => useProcSamples(read, 1_000_000, false));
    expect(result.current.map((s) => s.cpu.agentd)).toEqual([3, 5, 7]);
    expect(result.current[0]!.at).toBeLessThan(result.current[1]!.at);
    expect(result.current[1]!.at).toBeLessThan(1_000_000);
  });
});

describe('avatar details', () => {
  it('folds the long values', () => {
    const raw = detailRaw(SUSPENDED);
    expect(raw).toContain('3f9c2a71d0b4e8c5');
    expect(raw).toContain('voice_a │ default（summer 不可用）');
    expect(raw).toContain('SSAA 已关闭');
    expect(raw).toContain('shader cache miss');
    expect(raw).toContain('1520, 84');
    expect(raw).toContain('1.25×');
    expect(raw).not.toMatch(/[{}"]/);
  });

  it('a suspended host explains the missing render data', () => {
    expect(renderWhy(true, HEALTH.avatar, SUSPENDED)).toBe('画面暂停中 │ 屏幕睡眠');
    expect(renderWhy(true, HEALTH.avatar, null)).toBe('宿主未上报帧数据');
    expect(renderWhy(false, HEALTH.avatar, SUSPENDED)).toBe('当前窗口环境无法接收角色帧数据');
  });

  it('the host details sit under the charts with their raw text folded', async () => {
    const samples = RENDER_STATS.slice(0, 20).map((s) => ({ ...s, suspended: false }));
    render(<Resources samples={samples} renderWhy="" details={SUSPENDED} onProc={() => {}} />);
    const host = screen.getByRole('region', { name: '宿主详情' });
    expect(host.textContent).toContain('Metal');
    expect(host.textContent).toContain('3f9c2a71');
    expect(host.textContent).toContain('shader cache miss');
    expect(host.textContent).not.toContain('1520, 84');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /宿主详情原文/ })));
    expect(document.body.textContent).toContain('1520, 84');
  });

  it('the diag page without samples says why on the frame plate, with the host details only when the host sent some', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, avatar: { ...fake.avatar, onStats: () => () => {}, details: async () => SUSPENDED } };
    await mountPage(DiagPage, '&tab=render');
    expect((await screen.findByRole('region', { name: '宿主详情' })).textContent).toContain('Metal');
    expect(screen.getByRole('region', { name: '帧率' }).textContent).toContain('画面暂停中 │ 屏幕睡眠');
    cleanup();
    const none = async () => ({ renderer: null, build: null, pipeline: null, placement: null, livePose: null });
    window.agenticComplex = { ...fake, avatar: { ...fake.avatar, onStats: () => () => {}, details: none } };
    await mountPage(DiagPage, '&tab=render');
    await waitFor(() => expect(screen.getByRole('region', { name: '帧率' }).textContent).toContain('宿主未上报帧数据'));
    expect(screen.queryByRole('region', { name: '宿主详情' })).toBeNull();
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

  it('the 设置 › 画面 rows read the native values again when the menu flips beh.stay', async () => {
    const { bridge, push } = installPush();
    const read = vi.spyOn(bridge.settings, 'read');
    await mountPage(RenderGroup, '');
    await waitFor(() => expect(read).toHaveBeenCalled());
    const before = read.mock.calls.length;
    await act(async () => push()({ ids: ['beh.stay'] }));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
  });
});
