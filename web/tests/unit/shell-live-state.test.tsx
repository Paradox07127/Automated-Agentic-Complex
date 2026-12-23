import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ComputerUseState, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { Layout } from '../../src/shell/Layout';
import { visibleRoutes } from '../../src/shell/registry';
import { toast as pushToast } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const noop = () => {};
let bridge: AgenticComplexBridge;
const toasts = () => vi.mocked(pushToast).mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.mocked(pushToast).mockClear();
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('⌘K 停止说话', () => {
  const mount = () =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CmdPalette routes={visibleRoutes(true)} onClose={noop} onFlip={noop} />
      </QueryClientProvider>,
    );

  it('calls avatar.stopSpeech and says it stopped, or says why not in Chinese', async () => {
    const stop = vi.spyOn(bridge.avatar, 'stopSpeech').mockResolvedValueOnce().mockRejectedValueOnce({ code: 'failed', detail: '角色没有连上' });
    for (let i = 0; i < 2; i++) {
      const ui = mount();
      const option = within(screen.getByRole('listbox')).getByRole('option', { name: /停止语音输出/ });
      await act(async () => fireEvent.click(option));
      ui.unmount();
    }
    expect(stop).toHaveBeenCalledTimes(2);
    expect(toasts()).toEqual(['已停止语音输出', '未能停止语音输出：角色还没有准备好，请稍等几秒再试；仍不行请在托盘菜单选「重启后台服务与角色」']);
  });
});

describe('main window shell', () => {
  async function mountLayout() {
    stubMatchMedia();
    const root = createRootRoute({ component: Layout });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('navigation', { name: '主导航' });
  }

  it('shows the computer-use banner only while a session observes or acts, with a stop button', async () => {
    let push: (s: ComputerUseState) => void = noop;
    vi.spyOn(bridge.computerUse, 'onState').mockImplementation((cb) => ((push = cb), noop));
    vi.spyOn(bridge.computerUse, 'state').mockResolvedValue({ granted: ['observation'], active: false });
    const stop = vi.spyOn(bridge.computerUse, 'stop').mockResolvedValue();
    await mountLayout();
    // After the layout's /capabilities read, which sets the running switches.
    act(() => pluginsOn('computer_use'));
    expect(screen.queryByText('电脑操作进行中')).toBeNull();
    act(() => push({ granted: ['observation', 'control'], active: true }));
    const banner = (await screen.findByText('电脑操作进行中')).closest('[role="status"]') as HTMLElement;
    expect(banner.textContent).toContain('已允许：观察控件、执行操作');
    await act(async () => fireEvent.click(within(banner).getByRole('button', { name: '停止' })));
    expect(stop).toHaveBeenCalledTimes(1);
    act(() => push({ granted: ['observation', 'control'], active: false }));
    expect(screen.queryByText('电脑操作进行中')).toBeNull();
    pluginsReset();
  });
});
