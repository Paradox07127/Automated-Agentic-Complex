import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [],
  hotkeys: { hk_quick: '⌃Space', hk_ptt: '右 ⌥', hk_look: '⌃⌥L', hk_hide: '⌃⌥H' },
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  computerUseActive: false, plugins: ['light_ai', 'screen_reading'],
};

function stackBridge(): AgenticComplexBridge {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return bridge;
}

describe('快速输入', () => {
  function mount(extra: { presence?: unknown; plugins?: DesktopState['plugins']; runtime?: unknown } = {}) {
    const bridge = stackBridge();
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => (queueMicrotask(() => cb({ ...STATE, plugins: extra.plugins ?? STATE.plugins })), () => {}));
    if (extra.presence) vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (queueMicrotask(() => cb(extra.presence)), () => {}));
    if (extra.runtime) {
      const request = bridge.agentd.request.bind(bridge.agentd);
      vi.spyOn(bridge.agentd, 'request').mockImplementation(((method, path, body) =>
        path.startsWith('/character/runtime') ? Promise.resolve({ status: 200, body: extra.runtime }) : request(method, path, body)) as typeof request);
    }
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue();
    window.location.hash = '#/bubble?mode=input&still=1';
    render(<BubbleRoot />);
    return { openMain, restart };
  }

  it('opens as 未接入 while agentd is away, with 重启后台', async () => {
    const m = mount({ presence: { offline: true } });
    const status = await screen.findByRole('status', { name: '后台服务无响应' });
    expect(status.textContent).toContain('未接入');
    fireEvent.click(within(status).getByRole('button', { name: /重启后台/ }));
    expect(m.restart).toHaveBeenCalledWith('agentd');
  });

  it('opens as 未接入 without a model, and the button opens the model account row', async () => {
    const m = mount({ runtime: { ready: true, error: null, routes: { chat: { ready: false, error: 'native_login_required' } } } });
    const status = await screen.findByRole('status', { name: '未配置可用模型' });
    fireEvent.click(within(status).getByRole('button', { name: /前往设置/ }));
    expect(m.openMain).toHaveBeenCalledTimes(1);
    expect(m.openMain.mock.calls[0]![0]).toMatch(/^\/settings\?.*group=kernel.*item=svc/);
  });

  it('leaves 附上当前窗口 out with 屏幕识读 off', async () => {
    mount({ plugins: ['light_ai'] });
    await screen.findByRole('dialog', { name: '快速输入' });
    expect(screen.queryByRole('button', { name: /^附上当前窗口/ })).toBeNull();
  });
});
