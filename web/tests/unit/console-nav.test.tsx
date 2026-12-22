import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { ConsoleRoot } from '../../src/surfaces/desktop/ConsoleRoot';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';
import { isDisabled } from './dom';

// 控制台 on `stack.html#/console`, its own panel under the menu bar item.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

function stackBridge(): AgenticComplexBridge {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return bridge;
}

function mount(plugins = '', demo = '') {
  window.location.hash = `#/console?still=1${plugins ? `&plugins=${plugins}` : ''}${demo ? `&demo=${demo}` : ''}`;
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ConsoleRoot />
    </QueryClientProvider>,
  );
}

describe('控制台 panel', () => {
  it('drops the card when native hides the panel, so a later resize cannot show it again', () => {
    const bridge = stackBridge();
    let send: (c: DesktopCommand) => void = () => {};
    let visible: (v: boolean) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      send = cb;
      return () => {};
    });
    vi.spyOn(bridge.window, 'onVisibility').mockImplementation((cb) => {
      visible = cb;
      return () => {};
    });
    mount();
    const root = document.querySelector('[data-surface-root="console"]');
    flush(() => send({ kind: 'openConsole' }));
    flush(() => visible(true));
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
    // Native can close the panel without sending a command.
    flush(() => visible(false));
    expect(root?.children).toHaveLength(0);
    flush(() => send({ kind: 'openConsole' }));
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
  });
});

describe('控制台 page links', () => {
  it('the waiting row opens the 每日简报 switch with AI 对话 alone, and the tasks page with 派发任务与定时任务 on', async () => {
    for (const [plugins, want] of [['', '/features?item=plugins.daily_brief&focus=set-plugins.daily_brief&still=1'], ['light_ai,personal_agent', '/tasks?still=1']]) {
      const bridge = stackBridge();
      const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
      mount(plugins);
      await screen.findByRole('dialog', { name: 'Agentic Complex 菜单' });
      const row = await vi.waitFor(() => {
        const b = document.querySelector<HTMLElement>('[data-sec="waiting"] [role="button"], [data-sec="waiting"] button');
        if (!b) throw new Error('no waiting row');
        return b;
      });
      fireEvent.click(row);
      expect(openMain).toHaveBeenCalledExactlyOnceWith(want);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('asks once before 退出, and Escape takes the question back without closing the menu', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
    let send: (c: DesktopCommand) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      send = cb;
      return () => {};
    });
    mount();
    flush(() => send({ kind: 'openConsole' }));
    fireEvent.click(await screen.findByRole('button', { name: '退出 Agentic Complex' }));
    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog', { name: '退出确认' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog', { name: '退出确认' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '退出 Agentic Complex' }));
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '退出确认' })).getByRole('button', { name: '退出' }));
    expect(action).toHaveBeenCalledExactlyOnceWith('quit');
  });
});

describe('控制台 status row', () => {
  it('shows 后台 as starting while the shell starts it, not as unanswering', async () => {
    const bridge = stackBridge();
    const starting = { state: 'starting' as const, pid: null, backoff: null, code: null, detail: null };
    const onState = bridge.desktop.onState.bind(bridge.desktop);
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => onState((s) => cb({ ...s, pips: { ...s.pips, agentd: { ...s.pips.agentd, ...starting } } })));
    const rt = await bridge.app.runtime();
    const snapshot = { ...rt, processes: { ...rt.processes, agentd: { ...rt.processes.agentd, state: 'starting' as const } } };
    vi.spyOn(bridge.app, 'runtime').mockResolvedValue(snapshot);
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (queueMicrotask(() => cb(snapshot)), () => {}));
    mount();
    const row = await screen.findByRole('group', { name: '组件状态' });
    await vi.waitFor(() => expect(screen.getByText('后台服务启动中，就绪后将自动连接')).toBeTruthy());
    const agentd = row.children[0]!;
    expect(agentd.textContent).toContain('后台');
    expect(agentd.innerHTML).toContain('启动中');
    expect(agentd.innerHTML).not.toContain('无响应');
  });
});

describe('控制台 news', () => {
  function offlineInbox() {
    const bridge = stackBridge();
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body, headers) =>
      method === 'POST' && path === '/desktop/inbox/read'
        ? Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: null } } as never)
        : request(method, path, body, headers));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mount('', 'console-unread');
    return screen.findByRole('dialog', { name: 'Agentic Complex 菜单' });
  }

  it('says why a message did not open', async () => {
    await offlineInbox();
    await flush(async () => fireEvent.click(await screen.findByRole('button', { name: /「周报草稿」已交付/ })));
    expect(await screen.findByText('未能打开该消息，请重试')).toBeTruthy();
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
    expect(console.error).toHaveBeenCalled();
  });

  it('says why 全部已读 did not go through', async () => {
    await offlineInbox();
    await flush(async () => fireEvent.click(await screen.findByRole('button', { name: '全部已读' })));
    expect(await screen.findByText('未能标记为已读，请重试')).toBeTruthy();
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
  });
});

describe('控制台 her card while she is hidden', () => {
  function hiddenMount(hidden: boolean) {
    const bridge = stackBridge();
    const onState = bridge.desktop.onState.bind(bridge.desktop);
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => onState((s) => cb({ ...s, hidden })));
    mount();
    return bridge;
  }

  it('隐藏 hides her through desktop.action, once while it is asked, and says so when it failed', async () => {
    const bridge = hiddenMount(false);
    let answer: (() => void) | null = null;
    const action = vi.spyOn(bridge.desktop, 'action')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    const hide = await screen.findByRole('button', { name: '隐藏' }) as HTMLButtonElement;
    await flush(async () => fireEvent.click(hide));
    expect(await screen.findByText('未能隐藏角色，请重试')).toBeTruthy();
    expect(screen.getByText('应用未能完成该请求')).toBeTruthy();
    await flush(async () => fireEvent.click(hide));
    expect(isDisabled(hide)).toBe(true);
    fireEvent.click(hide);
    expect(action.mock.calls).toEqual([['hide'], ['hide']]);
    await flush(async () => answer?.());
    expect(screen.queryByText('未能隐藏角色，请重试')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
  });

  it('显示 shows her through desktop.action, once while it is asked, and says so when it failed', async () => {
    const bridge = hiddenMount(true);
    let answer: (() => void) | null = null;
    const action = vi.spyOn(bridge.desktop, 'action')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    const show = await screen.findByRole('button', { name: '显示' }) as HTMLButtonElement;
    await flush(async () => fireEvent.click(show));
    expect(await screen.findByText('未能显示角色，请重试')).toBeTruthy();
    await flush(async () => fireEvent.click(show));
    expect(isDisabled(show)).toBe(true);
    fireEvent.click(show);
    expect(action.mock.calls).toEqual([['show'], ['show']]);
    await flush(async () => answer?.());
    expect(screen.queryByText('未能显示角色，请重试')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
  });
});
