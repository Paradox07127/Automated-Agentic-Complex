import { Profiler } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { setDevMode } from '../../src/shell/devMode';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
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

  it('screen recording refused shows 屏幕录制未授权', async () => {
    answer({ microphone: 'granted', notifications: 'granted', screenRecording: 'denied' });
    mount('tab=overview');
    expect(await screen.findByText(/屏幕录制未授权/)).toBeTruthy();
  });
});

describe('diag voice reconnect', () => {
  const reconnect = async (tts: Record<string, unknown>) => {
    const fake = window.agenticComplex!;
    const down = { ...DIAG_STATE, connections: { ...DIAG_STATE.connections, tts: { ...DIAG_STATE.connections.tts, state: 'unreachable', reason: 'connect_failed', retry_after_s: null } } };
    window.agenticComplex = {
      ...fake,
      agentd: {
        ...fake.agentd,
        request: (m, p, b) =>
          p === '/diag/state' ? (Promise.resolve({ status: 200, body: down }) as never) : p === '/voice/reset' ? (Promise.resolve({ status: 200, body: { tts: { provider: 'local-gsv', retry_after_s: null, ...tts } } }) as never) : fake.agentd.request(m, p, b),
      },
    };
    mount('tab=overview');
    render(<ToastHost />);
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '重新连接' })));
    // The toast queue outlives a test: the newest toast is this one.
    return waitFor(() => document.querySelector('[data-kind="normal"]')?.lastElementChild ?? Promise.reject(new Error('no toast')));
  };

  it('a voice that answers but waits for its base model is not called reconnected: the toast says why she stays silent', async () => {
    const toast = await reconnect({ state: 'cold', reason: 'base_absent' });
    expect(toast.textContent).not.toBe('语音服务已重新连接');
    expect(toast.textContent).toContain('底模未下载');
  });
});

describe('diag voice reconnect', () => {
  it.each([
    ['off', null, '语音没有重新连接：语音已关闭。要用语音，请在设置里打开'],
    ['off', 'plugin_off', '语音没有重新连接：语音已关闭。要用语音，请在设置里打开'],
    ['probing', null, '仍在检测语音服务，结果出来后这一行会自动更新'],
    ['unreachable', null, '重新连接语音失败：无法连接'],
  ])('says what came of a reconnect that answered %s (%s)', async (state, reason, said) => {
    const agentd = window.agenticComplex!.agentd;
    const real = agentd.request.bind(agentd);
    vi.spyOn(agentd, 'request').mockImplementation(async (m, path, ...rest) => {
      if (m === 'POST' && path === '/voice/reset') return { status: 200, body: { tts: { provider: 'remote-ws', state, reason, retry_after_s: null } } } as never;
      const r = await real(m, path, ...rest);
      if (m !== 'GET' || path !== '/diag/state') return r;
      const s = r.body as typeof DIAG_STATE;
      return { ...r, body: { ...s, connections: { ...s.connections, tts: { ...s.connections.tts, state: 'unreachable', reason: null } } } };
    });
    mount('tab=overview');
    render(<ToastHost />);
    const reconnect = await screen.findByRole('button', { name: '重新连接' });
    // The toast queue outlives a test, and an earlier one may have said the same.
    const before = screen.queryAllByText(said).length;
    await act(async () => fireEvent.click(reconnect));
    await waitFor(() => expect(screen.queryAllByText(said)).toHaveLength(before + 1));
    expect(screen.queryAllByText(said).at(-1)!.closest('[data-kind]')?.getAttribute('data-kind')).toBe('normal');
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

  it('a restart the shell failed with a raw error says the cause is unknown and where to look, not the error', async () => {
    const restart = vi.spyOn(window.agenticComplex!.supervisor, 'restart').mockRejectedValueOnce({ code: 'failed', detail: 'EPIPE' });
    mount('tab=proc');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')?.textContent).toContain('pid 100'));
    await menu('重启后台服务', '重启后台服务');
    await waitFor(() => expect(screen.getByText('重启失败：原因未知。请再试一次；仍失败请重启应用，或在「日志」查看原因')).toBeTruthy());
    expect(restart).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('EPIPE');
  });
});

describe('diag reads off the tabs that show them', () => {
  /** The page on `tab` with its clocks running (no still=1); counts the page's commits. */
  function moving(tab: string) {
    window.location.hash = `#/diag?tab=${tab}`;
    const root = createRootRoute({ component: DiagPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?tab=${tab}`] }) });
    const drawn = { n: 0, client: createQueryClient() };
    render(
      <Profiler id="diag" onRender={() => void (drawn.n += 1)}>
        <QueryClientProvider client={drawn.client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </Profiler>,
    );
    return drawn;
  }

  it('does not draw 管道 again for each second of the renderer\'s frame rate, which only 总览 and 渲染 show', async () => {
    const fake = window.agenticComplex!;
    let push: (s: Parameters<Parameters<typeof fake.avatar.onStats>[0]>[0]) => void = () => {};
    vi.spyOn(fake.avatar, 'onStats').mockImplementation((cb) => ((push = cb), () => {}));
    const drawn = moving('flow');
    await screen.findByRole('tablist', { name: '诊断页签' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    const before = drawn.n;
    for (let i = 1; i <= 5; i++) act(() => push({ at: NOW + i * 1000, fps: 60 } as never));
    expect(drawn.n).toBe(before);
  });

  it('总览 draws a second of the renderer\'s stats only when its frame rate or P95 reading changes', async () => {
    const fake = window.agenticComplex!;
    let push: (s: Parameters<Parameters<typeof fake.avatar.onStats>[0]>[0]) => void = () => {};
    vi.spyOn(fake.avatar, 'onStats').mockImplementation((cb) => ((push = cb), () => {}));
    const drawn = moving('overview');
    await screen.findByRole('tablist', { name: '诊断页签' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => push({ at: NOW + 1000, fps: 60.2, frameMsP95: 8.31 } as never));
    const row = () => document.querySelector('[data-row="avatar"]')?.textContent ?? '';
    await waitFor(() => expect(row()).toContain('8.3'));
    const before = drawn.n;
    for (let i = 2; i <= 5; i++) act(() => push({ at: NOW + i * 1000, fps: 59.9, frameMsP95: 8.27 } as never));
    expect(drawn.n).toBe(before);
    act(() => push({ at: NOW + 6000, fps: 58.4, frameMsP95: 8.27 } as never));
    expect(drawn.n).toBeGreaterThan(before);
    expect(row()).toContain('58');
  });

  it('a supervisor.state read that brings the same processes draws the page once, not again when the read starts', async () => {
    const drawn = moving('state');
    await screen.findByRole('tablist', { name: '诊断页签' });
    await waitFor(() => expect(drawn.client.getQueryData(['diag', 'supervisor'])).toBeTruthy());
    await act(() => vi.advanceTimersByTimeAsync(0));
    const sup = window.agenticComplex!.supervisor;
    const read = sup.state.bind(sup);
    let answer = () => {};
    vi.spyOn(sup, 'state').mockImplementation(() => new Promise((r) => (answer = () => r(read()))));
    // react-query hands its updates to the page on a later task.
    const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
    const before = drawn.n;
    act(() => void drawn.client.refetchQueries({ queryKey: ['diag', 'supervisor'] }));
    await settle();
    vi.setSystemTime(NOW + 2000);
    act(() => answer());
    await settle();
    expect(drawn.n - before).toBe(1);
  });

  it('reads supervisor.state every 2 s only on 总览 and 进程, the tabs that show the processes', async () => {
    const every = vi.spyOn(window, 'setInterval');
    moving('flow');
    await screen.findByRole('tablist', { name: '诊断页签' });
    expect(every.mock.calls.filter((c) => c[1] === 2000)).toEqual([]);
    cleanup();
    every.mockClear();
    moving('proc');
    await screen.findByRole('tablist', { name: '诊断页签' });
    await waitFor(() => expect(every.mock.calls.filter((c) => c[1] === 2000)).toHaveLength(1));
  });
});

describe('diag top and bottom bars', () => {
  const made: HTMLElement[] = [];
  /** The page on `tab` inside the shell's slots: the top's tab plate and readouts, and the bottom bar. */
  function inShell(tab: string) {
    const slot = () => {
      const el = document.body.appendChild(document.createElement('div'));
      made.push(el);
      return el;
    };
    const [tabs, right, action, bottom] = [slot(), slot(), slot(), slot()];
    window.location.hash = `#/diag?tab=${tab}`;
    const root = createRootRoute({
      component: () => (
        <HeaderSlotContext.Provider value={{ tabs, right, action, bottom }}>
          <DiagPage />
        </HeaderSlotContext.Provider>
      ),
    });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&tab=${tab}`] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return { tabs, right, bottom };
  }
  afterEach(() => {
    for (const el of made.splice(0)) el.remove();
  });

  it.each(['overview', 'turns', 'lanes'])('on %s the tabs lie straight in the top\'s plate, so a narrow window gets its arrow to the tabs past the end', async (tab) => {
    const slots = inShell(tab);
    const list = await within(slots.tabs).findByRole('tablist', { name: '诊断页签' });
    expect(list.parentElement).toBe(slots.tabs);
  });

  it('总览\'s readouts fold 服务 away before the bar cuts its 实时 lamp', async () => {
    const slots = inShell('overview');
    expect((await within(slots.right).findByText('服务')).hasAttribute('data-fold')).toBe(true);
  });

  it('总览\'s 实时 lamp is drawn as on 对话轮次', async () => {
    const look = async (tab: string) => {
      const slots = inShell(tab);
      const lamp = (await within(slots.right).findByText('实时')).closest<HTMLElement>('[data-stub="StatusLamp"]')!;
      const seen = { size: lamp.dataset.size, onDark: lamp.dataset.onDark };
      cleanup();
      return seen;
    };
    expect(await look('overview')).toEqual(await look('turns'));
  });

  it('总览\'s bottom keys are one height: 暂停 and 复制诊断信息 are the size of the 重启 menu key', async () => {
    const slots = inShell('overview');
    const size = async (name: RegExp) => (await within(slots.bottom).findByRole('button', { name })).dataset.size;
    expect(await size(/暂停/)).toBe(await size(/重启/));
    expect(await size(/复制诊断信息/)).toBe(await size(/重启/));
  });
});
