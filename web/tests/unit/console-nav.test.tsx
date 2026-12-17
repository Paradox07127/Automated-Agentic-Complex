import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopAnchor, DesktopCommand, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { setDevMode } from '../../src/shell/devMode';
import { pageRoutes } from '../../src/shell/registry';
import { ConsoleRoot } from '../../src/surfaces/desktop/ConsoleRoot';
import { statusCells } from '../../src/surfaces/desktop/cmd/console/model';
import { PAGES } from '../../src/surfaces/desktop/cmd/console/Tiles';
import type { RuntimeSnapshot } from '../../src/bridge/protocol';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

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

function mount(plugins = '') {
  window.location.hash = `#/console?still=1${plugins ? `&plugins=${plugins}` : ''}`;
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ConsoleRoot />
    </QueryClientProvider>,
  );
}

describe('控制台 panel', () => {
  it('subscribes to native anchor liveness while closed and uses the reported screen room', () => {
    const bridge = stackBridge();
    const unsubscribe = vi.fn();
    let pushAnchor: (anchor: DesktopAnchor) => void = () => {};
    let send: (command: DesktopCommand) => void = () => {};
    const anchor = vi.spyOn(bridge.window, 'onAnchor').mockImplementation((receive) => {
      pushAnchor = receive;
      return unsubscribe;
    });
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((receive) => {
      send = receive;
      return () => {};
    });
    const { unmount } = mount();
    expect(screen.queryByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeNull();
    expect(anchor).toHaveBeenCalledTimes(1);
    flush(() => pushAnchor({ panel: 'console', state: 'settled', side: 'menubar', docked: null,
      far: false, toHead: null, room: { width: 900, height: 300 } }));
    flush(() => send({ kind: 'openConsole' }));
    const menu = screen.getByRole('dialog', { name: 'Agentic Complex 菜单' });
    expect(menu.style.maxHeight).toBe('276px');
    fireEvent.click(screen.getByRole('button', { name: '关闭菜单' }));
    expect(screen.queryByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeNull();
    expect(unsubscribe).not.toHaveBeenCalled();
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('shows the console on its own open command only, and nothing after a close', () => {
    const bridge = stackBridge();
    let send: (c: DesktopCommand) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      send = cb;
      return () => {};
    });
    mount();
    const root = document.querySelector('[data-surface-root="console"]');
    expect(root?.children).toHaveLength(0);
    flush(() => send({ kind: 'open', mode: 'ring' }));
    expect(root?.children).toHaveLength(0);
    flush(() => send({ kind: 'openConsole' }));
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
    flush(() => send({ kind: 'close' }));
    expect(root?.children).toHaveLength(0);
  });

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

describe('控制台 keys', () => {
  it('copy each page as its route.ts has it', () => {
    for (const p of PAGES) {
      const r = pageRoutes.find((x) => x.id === p.id)!;
      expect(p).toEqual({ id: r.id, icon: r.icon, ...(r.hotkey ? { hotkey: r.hotkey } : {}), ...(r.plugin ? { plugin: r.plugin } : {}), ...(r.pluginsAny ? { pluginsAny: r.pluginsAny } : {}) });
    }
  });
});

describe('控制台 card parts', () => {
  function open(room: number, demo = '') {
    const bridge = stackBridge();
    let send: (c: DesktopCommand) => void = () => {};
    let pushAnchor: (a: DesktopAnchor) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => ((send = cb), () => {}));
    vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => ((pushAnchor = cb), () => {}));
    window.location.hash = `#/console?still=1${demo ? `&demo=${demo}` : ''}`;
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ConsoleRoot />
      </QueryClientProvider>,
    );
    flush(() => pushAnchor({ panel: 'console', state: 'settled', side: 'status', docked: null, far: false, toHead: null, room: { width: 900, height: room } }));
    flush(() => send({ kind: 'openConsole' }));
    return bridge;
  }

  it('打开主窗口 has the focus', () => {
    open(820);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /打开主窗口/ }));
  });

  it('打开主窗口 carries no shortcut hint', () => {
    open(820);
    expect(screen.getByRole('button', { name: /打开主窗口/ }).textContent).toBe('打开主窗口');
  });

  it('her card says what she does as the bubble does: the state word when agentd sends no role.doing', () => {
    const bridge = stackBridge();
    let send: (c: DesktopCommand) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => ((send = cb), () => {}));
    vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (cb({ role: { state: 'running_tool', since: 1 } }), () => {}));
    mount();
    flush(() => send({ kind: 'openConsole' }));
    expect(screen.getByTitle('工具执行中')).toBeTruthy();
  });

  it('with 开发者模式 off the console opens no 诊断: no 查看诊断 on the config bar', () => {
    setDevMode(false);
    try {
      open(820, 'console-config');
      const config = screen.getByRole('alert');
      expect(within(config.querySelector('[data-part="actions"]') as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['打开设置']);
    } finally {
      setDevMode(true);
    }
  });

  it('the config error bar carries its buttons and its second line', () => {
    open(820, 'console-config');
    const config = screen.getByRole('alert');
    expect(config.querySelector('[data-part="detail"]')?.textContent).toBe('配置文件第 12 行不是有效的 JSON');
    expect(within(config.querySelector('[data-part="actions"]') as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['打开设置', '查看诊断']);
  });
});

describe('控制台 page links', () => {
  it('open the main window and close the console', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    const close = vi.spyOn(bridge.window, 'close');
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /打开主窗口/ }));
    expect(openMain).toHaveBeenCalledExactlyOnceWith('/home?still=1');
    expect(screen.queryByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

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

  it('任务 is locked on the 派发任务与定时任务 switch while it and 每日简报 are off, opens 每日简报 unlocked with 每日简报 on, and the tasks page with 派发任务与定时任务 on', async () => {
    for (const [plugins, locked, want] of [
      ['', true, '/features?item=plugins.personal_agent&focus=set-plugins.personal_agent&still=1'],
      ['light_ai,screen_awareness,daily_brief', false, '/overview?still=1'],
      ['light_ai,coding_sessions', false, '/tasks?still=1'],
      ['light_ai,personal_agent', false, '/tasks?still=1'],
    ] as const) {
      const bridge = stackBridge();
      const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
      mount(plugins);
      const keys = await screen.findByRole('group', { name: '常用入口' });
      const tasks = within(keys).getByRole('button', { name: '任务' });
      expect(!!tasks.querySelector('[data-icon="lock"]'), plugins).toBe(locked);
      expect(tasks.hasAttribute('aria-description'), plugins).toBe(locked);
      // 对话 and 记忆 run on the default plug-ins.
      for (const name of ['对话', '记忆']) expect(within(keys).getByRole('button', { name }).querySelector('[data-icon="lock"]'), name).toBeNull();
      fireEvent.click(tasks);
      expect(openMain).toHaveBeenCalledExactlyOnceWith(want);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('are 对话, 任务, 记忆, 每日简报, 角色 and 设置: 快速输入 opens from her hover buttons, her wheel and its hot key', async () => {
    stackBridge();
    mount();
    const keys = await screen.findByRole('group', { name: '常用入口' });
    expect(within(keys).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['对话', '任务', '记忆', '每日简报', '角色', '设置']);
  });

  it('每日简报 is locked on its switch while off and opens its page while on; 角色 and 设置 always open theirs', async () => {
    for (const [plugins, locked, want] of [
      ['light_ai', true, '/features?item=plugins.daily_brief&focus=set-plugins.daily_brief&still=1'],
      // 每日简报 needs 屏幕感知: on without it, the key is locked on 屏幕感知's switch.
      ['light_ai,daily_brief', true, '/features?item=plugins.screen_awareness&focus=set-plugins.screen_awareness&still=1'],
      ['light_ai,daily_brief,screen_awareness', false, '/overview?still=1'],
    ] as const) {
      const bridge = stackBridge();
      const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
      mount(plugins);
      const keys = await screen.findByRole('group', { name: '常用入口' });
      const brief = within(keys).getByRole('button', { name: '每日简报' });
      expect(!!brief.querySelector('[data-icon="lock"]'), plugins).toBe(locked);
      fireEvent.click(brief);
      expect(openMain).toHaveBeenCalledExactlyOnceWith(want);
      cleanup();
      vi.restoreAllMocks();
    }
    for (const [name, want] of [['角色', '/character?still=1'], ['设置', '/settings?still=1']]) {
      const bridge = stackBridge();
      const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
      mount('light_ai');
      const key = within(await screen.findByRole('group', { name: '常用入口' })).getByRole('button', { name });
      expect(key.querySelector('[data-icon="lock"]'), name).toBeNull();
      fireEvent.click(key);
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

describe('控制台 her card while she is hidden', () => {
  function hiddenMount(hidden: boolean) {
    const bridge = stackBridge();
    const onState = bridge.desktop.onState.bind(bridge.desktop);
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => onState((s) => cb({ ...s, hidden })));
    mount();
    return bridge;
  }

  it('offers 隐藏 while she shows and 显示 while she is hidden', async () => {
    hiddenMount(false);
    expect(await screen.findByRole('button', { name: '隐藏' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '显示' })).toBeNull();
    cleanup();
    vi.restoreAllMocks();
    hiddenMount(true);
    expect(await screen.findByRole('button', { name: '显示' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '隐藏' })).toBeNull();
  });

  it('隐藏 hides her through desktop.action, once while it is asked, and says so when it failed', async () => {
    const bridge = hiddenMount(false);
    let answer: (() => void) | null = null;
    const action = vi.spyOn(bridge.desktop, 'action')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    const hide = await screen.findByRole('button', { name: '隐藏' }) as HTMLButtonElement;
    await flush(async () => fireEvent.click(hide));
    expect(await screen.findByText('未能隐藏角色，请重试。')).toBeTruthy();
    await flush(async () => fireEvent.click(hide));
    expect(hide.disabled).toBe(true);
    fireEvent.click(hide);
    expect(action.mock.calls).toEqual([['hide'], ['hide']]);
    await flush(async () => answer?.());
    expect(screen.queryByText('未能隐藏角色，请重试。')).toBeNull();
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
    expect(await screen.findByText('未能让角色回到桌面，请重试。')).toBeTruthy();
    await flush(async () => fireEvent.click(show));
    expect(show.disabled).toBe(true);
    fireEvent.click(show);
    expect(action.mock.calls).toEqual([['show'], ['show']]);
    await flush(async () => answer?.());
    expect(screen.queryByText('未能让角色回到桌面，请重试。')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Agentic Complex 菜单' })).toBeTruthy();
  });
});

describe('控制台 status cells', () => {
  const rt = { processes: { agentd: { state: 'running' }, avatar: { state: 'running' } }, tts: { state: 'ready' } } as unknown as RuntimeSnapshot;

  it('后台 and 角色 link to 诊断 in 开发者模式 only; 语音 always opens its settings', () => {
    expect(statusCells(rt, null, false, true).map((c) => c.to?.page)).toEqual(['diag', 'diag', 'settings']);
    expect(statusCells(rt, null, false, false).map((c) => c.to?.page)).toEqual([undefined, undefined, 'settings']);
  });
});
