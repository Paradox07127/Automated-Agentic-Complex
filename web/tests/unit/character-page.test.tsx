import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi, beforeEach } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS } from '../../src/mock/character';
import { CharacterPage } from '../../src/pages/character/Page';
import { Rail } from '../../src/pages/character/Rail';
import { toast as pushToast } from '../../src/shell/toast';
import type { AvatarAction, AgenticComplexBridge } from '../../src/bridge/protocol';
import { MotionEditDialog } from '../../src/features/character/MotionEditDialog';
import type { MotionLibrary } from '../../src/features/character/useMotionLibrary';
import { useSwitch } from '../../src/pages/character/useSwitch';
import type { CharacterProfile } from '../../src/domain';
import { useMotions } from '../../src/pages/character/useMotions';
import { setNavRouter } from '../../src/shell/nav';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup, SizeRow } from '../../src/pages/settings/groups/Character';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { useOutfitImport } from '../../src/pages/character/useOutfitImport';
import { isDisabled } from './dom';
import type { ImportState } from '../../../protocol/ui-bridge/motion.mts';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

async function mount(search = '', component: RouteComponent = CharacterPage) {
  window.location.hash = `#/character?still=1${search}`;
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('[data-page]')).not.toBeNull());
  return router;
}

const stage = () => document.querySelector('[data-stage]') as HTMLElement;

/** The window regains focus: the page reads its stale queries, the roster among them, again. */
async function rereadOnFocus() {
  try {
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
  } finally {
    focusManager.setFocused(undefined);
  }
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('character · 角色与动作', () => {
  it('leaves a missing motion out of the table and says why a link to it cannot preview', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    await mount('&pane=motion&row=think');
    const grid = await screen.findByRole('grid', { name: '全部动作' });
    expect(grid.querySelector('[data-motion="think"]')).toBeNull();
    // The slot under the stage says why 桌面预览 is off.
    await waitFor(() => expect(within(stage()).getByRole('status').textContent).toContain('缺少 think_02 │ 不支持预览'));
    expect(screen.getByRole('button', { name: /桌面预览/ }).getAttribute('aria-disabled')).toBe('true');
    // A link to a motion her behaviour alone plays: not listed either, and the slot says why.
    cleanup();
    await mount('&pane=motion&row=walk');
    expect((await screen.findByRole('grid', { name: '全部动作' })).querySelector('[data-motion="walk"]')).toBeNull();
    await waitFor(() => expect(within(stage()).getByRole('status').textContent).toContain('由行为触发 │ 不支持单独预览'));
  });
});

describe('角色 page layout', () => {
  it('opens 语音 on 声线 for a link to one of its rows, which the link can land on', async () => {
    setPlugins({ [pluginKey('voice')]: true });
    onTestFinished(() => pluginsReset());
    await mount('&pane=voice&demo=voice-openai&row=voice_openai_voice&focus=set-voice_openai_voice');
    expect((await screen.findByRole('tab', { name: /声线/ })).getAttribute('aria-selected')).toBe('true');
    const voice = await waitFor(() => document.querySelector('[data-nav-target="set-voice_openai_voice"]') as HTMLElement);
    expect(voice.getAttribute('role')).toBe('group');
  });

  it('keeps a damaged package manageable without letting the user activate it', async () => {
    await mount('&pane=manage&pkg=damaged');
    const list = await screen.findByRole('region', { name: '角色管理' });
    await within(list).findByText('未命名角色包');
    const heads = screen.getByRole('group', { name: '角色头像' });
    expect(within(heads).queryByRole('button', { name: /未命名角色包/ })).toBeNull();
    cleanup();
    await mount('&pkg=damaged');
    fireEvent.click(await screen.findByRole('button', { name: '全部角色' }));
    const pop = screen.getByRole('dialog', { name: '全部角色' });
    const damaged = await within(pop).findByRole('button', { name: '未命名角色包' });
    expect(isDisabled(damaged)).toBe(true);
  });

  it('marks a package the renderer cannot load in 角色管理, says why, and offers 重新导入 and 换回别的角色', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const imported = vi.spyOn(bridge.character, 'import');
    vi.mocked(pushToast).mockClear();
    await mount('&pane=manage&pkg=unloadable');
    const list = await screen.findByRole('region', { name: '角色管理' });
    const row = (await within(list).findByText('祀')).closest('li') as HTMLElement;
    expect(within(row).getByText('画面载不进这个角色包')).toBeTruthy();
    const notice = within(list).getByRole('alert');
    expect(notice.textContent).toContain('「祀」的角色包载不进去');
    expect(notice.textContent).toContain('角色包缺少渲染数据文件');
    // The renderer's own words stay in 详情.
    expect(notice.textContent).not.toContain('frame.bin');
    await act(async () => void fireEvent.click(within(notice).getByRole('button', { name: /详情/ })));
    expect(within(notice).getByText(/frame\.bin/).closest('[data-part="raw"]')).not.toBeNull();
    await act(async () => void fireEvent.click(within(notice).getByRole('button', { name: '重新导入' })));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('原来那个文件'), expect.anything());
    expect(imported).toHaveBeenCalledWith({ step: 'inspect', folder: false }, undefined);
    await act(async () => void fireEvent.click(within(notice).getByRole('button', { name: '换回别的角色' })));
    expect(await screen.findByRole('dialog', { name: '切换至 佩丽卡？' })).toBeTruthy();
    // Without the shell's mark the rows are as before.
    cleanup();
    await mount('&pane=manage');
    const plain = await screen.findByRole('region', { name: '角色管理' });
    await within(plain).findByText('祀');
    expect(within(plain).queryByText('画面载不进这个角色包')).toBeNull();
    expect(within(plain).queryByRole('button', { name: '换回别的角色' })).toBeNull();
  });

  it('offers no 换回别的角色 when no other package in 角色管理 loads', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const list = bridge.character.list;
    vi.spyOn(bridge.character, 'list').mockImplementation(async () => (await list()).filter((c) => c.id === 'si'));
    await mount('&pane=manage&pkg=unloadable');
    const region = await screen.findByRole('region', { name: '角色管理' });
    const notice = await within(region).findByRole('alert');
    expect(notice.textContent).toContain('「祀」的角色包载不进去');
    expect(within(notice).getByRole('button', { name: '重新导入' })).toBeTruthy();
    expect(within(notice).queryByRole('button', { name: '换回别的角色' })).toBeNull();
  });

  it('opens 这个角色包’s ··· on 总览: 导出 exports her package, 卸载… asks first, 角色管理 opens the list', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const exported = vi.spyOn(bridge.character, 'exportPackage');
    const removed = vi.spyOn(bridge.character, 'removePackage');
    const router = await mount();
    setNavRouter(router);
    const more = await screen.findByRole('button', { name: '角色包操作' });
    await act(async () => void fireEvent.click(more));
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '导出' })));
    expect(exported).toHaveBeenCalledWith('si');
    await act(async () => void fireEvent.click(more));
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '卸载…' })));
    const ask = await screen.findByRole('alertdialog', { name: '卸载 祀？' });
    expect(removed).not.toHaveBeenCalledWith('si', expect.anything());
    await act(async () => void fireEvent.click(within(ask).getByRole('button', { name: '取消' })));
    await act(async () => void fireEvent.click(more));
    await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name: '角色管理' })));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ pane: 'manage' }));
  });

  it('sets every rail name a size smaller only while one of them does not fit, and measures again when the rail is resized', () => {
    // Each name needs 7 px a character; every cell has `room` inside its padding.
    let room = 20;
    const resized: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) {
        resized.push(cb);
      }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-label') ? 7 * (this.textContent ?? '').length : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.stub === 'RailCell' ? room : 0;
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    render(<Rail value="voice" onGo={vi.fn()} />);
    const rail = screen.getByRole('navigation', { name: '角色分区' });
    expect(rail.hasAttribute('data-tight')).toBe(false);
    room = 10;
    act(() => resized.forEach((cb) => cb()));
    expect(rail.hasAttribute('data-tight')).toBe(true);
    room = 20;
    act(() => resized.forEach((cb) => cb()));
    expect(rail.hasAttribute('data-tight')).toBe(false);
  });
});

describe('character · availability and refetches', () => {
  /** Pushes runtime snapshots the test writes. */
  const pushes = (bridge: ReturnType<typeof createFakeBridge>) => {
    let push: (s: RuntimeSnapshot) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    return async (avatar: Partial<RuntimeSnapshot['processes']['avatar']>) => {
      const s = await bridge.app.runtime();
      await act(async () => push({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, ...avatar } } }));
    };
  };

  it('follows the avatar process from the runtime pushes: stopped is offline, running again is back', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const push = pushes(bridge);
    await mount();
    await screen.findByText('祀');
    expect(screen.queryAllByText('角色未运行')).toEqual([]);
    await push({ state: 'backoff', backoff: 8 });
    expect((await screen.findByText('角色未运行')).closest('[role="status"]')?.textContent).toContain('将在 8 秒后重试');
    await push({ state: 'running', backoff: null });
    await waitFor(() => expect(screen.queryAllByText('角色未运行')).toEqual([]));
  });

  it('reads her motions once the renderer shows her, not while it is still connecting', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const connected = await bridge.app.runtime();
    vi.spyOn(bridge.app, 'runtime').mockResolvedValue({ ...connected, character: { ...connected.character, shown: null } });
    let push: (s: RuntimeSnapshot) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    // The shell refuses the read until the renderer has said hello.
    let shown = false;
    const read = bridge.avatar.actions;
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(() => (shown ? read() : Promise.reject({ code: 'failed', detail: '角色还没连上' })));
    await mount('&demo=ok&pane=motion');
    await screen.findByRole('group', { name: '角色头像' });
    shown = true;
    await act(async () => push(connected));
    expect(await screen.findByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(screen.queryByText(/读取动作失败/)).toBeNull();
  });

  it('keeps the operator and its unsaved switches when a roster reread fails, and says so', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    await mount('&demo=ok&pane=motion');
    await waitFor(() => expect(screen.getByText(/已修改/).textContent).toContain('2'));
    const list = vi.spyOn(bridge.character, 'list').mockRejectedValue({ code: 'failed', detail: 'catalog' });
    await rereadOnFocus();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('读取角色列表失败'));
    expect(screen.getByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(screen.getByText(/已修改/).textContent).toContain('2');
    // The bar's 重试 reads the roster again.
    list.mockRestore();
    await act(async () => void fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' })));
    await waitFor(() => expect(screen.queryByText(/读取角色列表失败/)).toBeNull());
  });

  it('says so when the restart is refused instead of announcing it', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const push = pushes(bridge);
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockRejectedValue({ code: 'failed', detail: '没有数据目录（配置出错）' });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(pushToast).mockClear();
    await mount();
    await screen.findByText('祀');
    await push({ state: 'stopped' });
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重启角色画面' })));
    // The shell's own sentence for the refusal.
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('未能重启角色：没有数据目录（配置出错）', { severity: 'danger' }));
    expect(pushToast).not.toHaveBeenCalledWith('正在重启角色画面…');
    // A raw error goes to the log only; the toast says it in general words.
    restart.mockRejectedValue({ code: 'invalid_args', detail: 'supervisor target' });
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重启角色画面' })));
    await waitFor(() => expect(pushToast).toHaveBeenLastCalledWith('未能重启角色：操作未能完成，原因未知', { severity: 'danger' }));
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ detail: 'supervisor target' }));
  });

  it('offers 重新导入, not a restart that fails again, when the renderer cannot load her package', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const push = pushes(bridge);
    await mount();
    await screen.findByText('祀');
    await push({ state: 'failed', code: 'pack_clip_missing', detail: 'missing clips/idle.bin' });
    const row = (await screen.findByText('这个角色包载不进去')).closest('[role="alert"]') as HTMLElement;
    expect(row.textContent).toContain('角色包缺少它要用的动作文件');
    expect(within(row).getByRole('button', { name: '重新导入' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重启角色画面' })).toBeNull();
    // The shell cannot switch while no renderer runs.
    expect(within(row).queryByRole('button', { name: '换回别的角色' })).toBeNull();
    // Any other cause keeps the restart.
    await push({ state: 'failed', code: 'host_exit', detail: null });
    expect(await screen.findByRole('button', { name: '重启角色画面' })).toBeTruthy();
    expect(screen.queryByText('这个角色包载不进去')).toBeNull();
    expect(screen.queryByRole('button', { name: '换回别的角色' })).toBeNull();
  });

  it('offers no 换回别的角色 in 角色管理 while the renderer that cannot load her package is down', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const push = pushes(bridge);
    await mount('&pane=manage&pkg=unloadable');
    const list = await screen.findByRole('region', { name: '角色管理' });
    await within(list).findByText('祀');
    await push({ state: 'failed', code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in characters\\si' });
    const notice = await within(list).findByRole('alert');
    expect(notice.textContent).toContain('「祀」的角色包载不进去');
    expect(within(notice).getByRole('button', { name: '重新导入' })).toBeTruthy();
    expect(within(notice).queryByRole('button', { name: '换回别的角色' })).toBeNull();
  });

  it('drops 未连接 once the shell is connected to agentd again, though her state was last read while it was not', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    // agentd runs again before the shell's own connection to it is back: a read then still fails as offline.
    let up = false;
    vi.spyOn(bridge.agentd, 'connection').mockImplementation(async () => (up ? 'connected' : 'offline'));
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, ...rest) =>
      !up && path === '/character/state' ? Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: 'agentd is unreachable' } }) : request(method, path, ...rest));
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    vi.mocked(pushToast).mockClear();
    await mount();
    const bar = await screen.findByRole('status', { name: '后台服务' });
    await act(async () => void fireEvent.click(within(bar).getByRole('button', { name: /重启后台服务/ })));
    expect(pushToast).toHaveBeenCalledWith('正在重新连接后台服务…');
    // Until agentd answers again the key says it is restarting and a second press restarts nothing.
    const busy = within(bar).getByRole('button', { name: '正在重启…' });
    await act(async () => void fireEvent.click(busy));
    expect(restart).toHaveBeenCalledTimes(1);
    up = true;
    await waitFor(() => expect(screen.queryByRole('status', { name: '后台服务' })).toBeNull(), { timeout: 4000 });
    expect(pushToast).toHaveBeenCalledWith('后台服务已恢复');
  });
});

describe('head strip, rename, operator and switch confirm edge cases', () => {
  const noop = () => {};
  const ROSTER = [
    { id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '佩丽卡', en: 'PELICA', active: false, voice: true, appearances: [] },
    { id: 'cedar', name: '陈千语', en: 'CEDAR', active: false, voice: true, appearances: [] },
  ];

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('rename dialog', () => {
    it('does not save on the Enter that ends an IME composition', () => {
      const rename = vi.fn();
      const library = { rename, remove: noop, busy: false } as unknown as MotionLibrary;
      render(<MotionEditDialog edit={{ kind: 'rename', id: 'm', title: 'shi' }} removeNote="" onEdit={noop} library={library} />);
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', isComposing: true });
      expect(rename).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      expect(rename).toHaveBeenCalledWith('m', 'shi');
    });
  });

  describe('switch confirm', () => {
    it('asks only about the head clicked last when an earlier task read answers later', async () => {
      const reads: Array<(t: Array<{ title: string }>) => void> = [];
      const ask = vi.fn();
      const { result } = renderHook(() => useSwitch({ initial: { phase: 'idle' }, runningTasks: () => new Promise((r) => reads.push(r)), ask, onDone: noop }));
      act(() => result.current.request(ROSTER[1]!, 'si'));
      act(() => result.current.request(ROSTER[2]!, 'si'));
      await act(async () => reads[1]!([]));
      await act(async () => reads[0]!([]));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask.mock.calls[0]?.[0].title).toBe('切换至 陈千语？');
    });
  });
});

describe('switches, layers and motions around the page', () => {
  // The stage as what it is asked to play.
  let bridge: AgenticComplexBridge;

  beforeEach(() => {
    bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
  });
  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
    vi.restoreAllMocks();
  });

  const noop = () => {};
  const click = (el: Element) => act(async () => void fireEvent.click(el));
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-motion="${id}"]`);
  /** Clicks a 开 / 关 switch only when it is not at `on` yet. */
  const turn = async (sw: HTMLElement, on: boolean) => {
    if ((sw.getAttribute('aria-checked') === 'true') !== on) await click(sw);
  };
  /** A motion's 开 / 关 on the 开关 tab, opened first. */
  const switchOf = async (id: string) => {
    const tab = screen.getByRole('tab', { name: /开关/ });
    if (tab.getAttribute('aria-selected') !== 'true') await click(tab);
    return within(document.querySelector<HTMLElement>(`[data-motion-switch="${id}"]`)!).getByRole('switch');
  };
  const rail = (name: string) => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name });
  const deferred = <T,>() => {
    let ok!: (v: T) => void;
    const p = new Promise<T>((r) => (ok = r));
    return { p, ok };
  };

  async function mount(search = '') {
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('navigation', { name: '角色分区' });
    return router;
  }

  describe('a switch the page did not start', () => {
    it('locks the motion switches while the host switches from the tray', async () => {
      let push: (s: RuntimeSnapshot) => void = noop;
      vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
        push = cb;
        return noop;
      });
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await switchOf('nod');
      const off = () => within(document.querySelector<HTMLElement>('[data-motion-switch="nod"]')!).getByRole('switch').getAttribute('aria-disabled') === 'true';
      expect(off()).toBe(false);
      const s = await bridge.app.runtime();
      await act(async () => push({ ...s, character: { ...s.character, switching: true } }));
      expect(off()).toBe(true);
    });
  });

  describe('useSwitch', () => {
    it('drops a head’s pending confirm once 重试 starts another run', async () => {
      const tasks = deferred<ReadonlyArray<{ title: string }>>();
      const ask = vi.fn();
      vi.spyOn(bridge.character, 'switchTo').mockImplementation(() => new Promise(noop));
      const b = { id: 'voice_a', name: '佩丽卡' } as CharacterProfile;
      const c = { id: 'third', name: '陈千语' } as CharacterProfile;
      const { result } = renderHook(() => useSwitch({ initial: { phase: 'failed', target: c, stage: null, reason: '' }, runningTasks: () => tasks.p, ask, onDone: noop }));
      act(() => result.current.request(b, 'si', '祀'));
      act(() => void result.current.retry());
      expect(result.current.state.phase).toBe('running');
      await act(async () => tasks.ok([]));
      expect(ask).not.toHaveBeenCalled();
    });
  });

  describe('useMotions', () => {
    it('drops the loop of the character before', async () => {
      const { result, rerender } = renderHook((p: { character: string }) => useMotions({ character: p.character, actions: MOTIONS, toast: noop }), { initialProps: { character: 'si' } });
      const nod = MOTIONS.find((a) => a.id === 'nod')!;
      await act(async () => result.current.preview(nod, 1, true));
      expect(result.current.play?.loop).toBe(true);
      rerender({ character: 'voice_a' });
      expect(result.current.play).toBeNull();
    });
  });

  describe('the page around 动作', () => {
    it('asks before 舞蹈 drops unsaved motion switches, and goes there once confirmed', async () => {
      const router = await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await turn(await switchOf('nod'), false);
      await click(rail('舞蹈'));
      const ask = screen.getByRole('dialog', { name: '放弃未保存的动作开关？' });
      expect(ask.textContent).toContain('前往舞蹈页');
      expect(router.state.location.search).toMatchObject({ pane: 'motion' });
      await click(within(ask).getByRole('button', { name: '放弃并前往' }));
      await waitFor(() => expect(router.state.location.search).toMatchObject({ pane: 'mmd' }));
    });

    it('reads her actions and 编排 again when a motion import from the desktop ends', async () => {
      const pushes: Array<(s: ImportState) => void> = [];
      vi.spyOn(bridge.character, 'onImport').mockImplementation((cb) => (pushes.push(cb), noop));
      const actions = vi.spyOn(bridge.avatar, 'actions');
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      const reads = actions.mock.calls.length;
      const push = (s: ImportState) => act(async () => pushes.forEach((p) => p(s)));
      await push({ running: true, kind: 'motion', title: 'wave', stage: 'write', fraction: 0.5 });
      expect(actions.mock.calls.length).toBe(reads);
      await push({ running: false, kind: null, title: null, stage: null, fraction: 0 });
      await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(reads));
    });

    it('asks before the 舞蹈 cell, with 舞蹈 off, drops unsaved motion switches on its way to 功能', async () => {
      setPlugins({ [pluginKey('dance')]: false });
      try {
        const router = await mount('&pane=motion');
        await waitFor(() => expect(row('nod')).not.toBeNull());
        await turn(await switchOf('nod'), false);
        await click(rail('舞蹈'));
        const ask = screen.getByRole('dialog', { name: '放弃未保存的动作开关？' });
        expect(router.state.location.search).toMatchObject({ pane: 'motion' });
        await click(within(ask).getByRole('button', { name: '放弃并前往' }));
        await waitFor(() => expect(router.state.location.pathname).toBe('/features'));
      } finally {
        pluginsReset();
      }
    });
  });
});

describe('switching characters on the page', () => {
  let bridge: AgenticComplexBridge;
  /** The character the fake host has on the desktop. */
  let who = 'si';

  const NOD = MOTIONS.find((a) => a.id === 'nod')!;
  const B_ONLY: AvatarAction = { id: 'b_only', label: '只有佩丽卡', enabled: true, section: 'talk', durationS: 1, playable: true };

  beforeEach(() => {
    bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    who = 'si';
    // The host has her actions by the time it pushes the switch, before the page hears of it.
    bridge.app.onRuntime((s) => void (who = s.character.current ?? who));
    const actions = bridge.avatar.actions.bind(bridge.avatar);
    // 佩丽卡 has nod too, and one action 祀 lacks.
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => (who === 'voice_a' ? [{ ...NOD }, { ...B_ONLY }] : actions()));
  });
  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
    vi.restoreAllMocks();
  });

  async function mount(search = '') {
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('navigation', { name: '角色分区' });
    return router;
  }

  const click = (el: Element) => act(async () => void fireEvent.click(el));
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-motion="${id}"]`);
  const switchRow = (id: string) => document.querySelector<HTMLElement>(`[data-motion-switch="${id}"]`);
  /** Turns a motion's 开 / 关 off on the 开关 tab, clicking it only while it is on. */
  const turnOff = async (id: string) => {
    await click(screen.getByRole('tab', { name: /开关/ }));
    const sw = within(switchRow(id)!).getByRole('switch');
    if (sw.getAttribute('aria-checked') === 'true') await click(sw);
  };
  const rail = (name: string) => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name });

  /** Switches on 总览 (the only page with the head strip), then goes back to 动作. */
  async function switchTo(name: string) {
    await click(rail('总览'));
    const heads = await screen.findByRole('group', { name: '角色头像' });
    await click(within(heads).getByRole('button', { name }));
    await click(within(await screen.findByRole('dialog')).getByRole('button', { name: '切换' }));
    await waitFor(() => expect(within(screen.getByRole('group', { name: '角色头像' })).getByRole('button', { name }).getAttribute('aria-current')).toBe('true'));
    await click(rail('动作'));
  }

  describe('a switch on the character page', () => {
    it('reads her actions again: 佩丽卡 does not keep 祀’s table', async () => {
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      expect(row('b_only')).toBeNull();
      await switchTo('佩丽卡');
      await waitFor(() => expect(row('b_only')).not.toBeNull());
      expect(row('think')).toBeNull();
    });

    it('drops the unsaved switches of the character before', async () => {
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await turnOff('nod');
      expect(within(switchRow('nod')!).queryByLabelText('未保存')).not.toBeNull();
      await switchTo('佩丽卡');
      await waitFor(() => expect(switchRow('b_only')).not.toBeNull());
      expect(within(switchRow('nod')!).queryByLabelText('未保存')).toBeNull();
      expect(screen.queryByText(/已修改/)).toBeNull();
    });
  });
});

describe('panes: import banner, size, voice, mod settings and motion table', () => {
  let bridge: AgenticComplexBridge;
  const noop = () => {};

  beforeEach(() => {
    bridge = createFakeBridge({ surface: 'main', still: true, capabilities: { nativeFilePicker: true } });
    window.agenticComplex = bridge;
  });
  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
    vi.restoreAllMocks();
    localStorage.clear();
  });

  const client = () => createQueryClient();
  const FIELD = { ok: true as const, appearance: { id: 'imported_field', name: '野外装' }, warnings: [] };

  describe('外观 · 刚导入', () => {
    const hook = () => renderHook(({ character }) => useOutfitImport(noop, character, noop), { initialProps: { character: 'si' } });

    it('does not land an import on the character switched to meanwhile', async () => {
      let done!: (r: typeof FIELD) => void;
      vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(new Promise((r) => (done = r)));
      const { result, rerender } = hook();
      act(() => result.current.run());
      rerender({ character: 'voice_a' });
      await act(async () => done(FIELD));
      expect(result.current.landed).toBeNull();
    });
  });

  describe('设置 · 画面 · 大小 · 先后两次请求', () => {
    it('keeps the newer size when an older size request fails, and rolls back only the newest one', async () => {
      const asks: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
      vi.spyOn(bridge.avatar, 'setScale').mockImplementation(() => new Promise<void>((resolve, reject) => asks.push({ resolve, reject })));
      render(<SizeRow toast={noop} offline={false} />);
      const range = screen.getByRole('slider', { name: '角色大小' }) as HTMLInputElement;
      await waitFor(() => expect(range.value).toBe('100'));
      fireEvent.change(range, { target: { value: '120' } });
      await waitFor(() => expect(asks).toHaveLength(1));
      fireEvent.change(range, { target: { value: '140' } });
      await waitFor(() => expect(asks).toHaveLength(2));
      await act(async () => asks[0]!.reject({ code: 'failed' }));
      expect(range.value).toBe('140');
      await act(async () => asks[1]!.reject({ code: 'failed' }));
      expect(range.value).toBe('120');
    });
  });

  describe('设置 · 画面 · 大小 while she is not running', () => {
    it('holds the slider: a size sent then reaches no renderer and is not kept for her restart', async () => {
      const s = await bridge.app.runtime();
      const stopped = { ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state: 'stopped' as const } } };
      vi.spyOn(bridge.app, 'runtime').mockResolvedValue(stopped);
      vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(stopped), () => {}));
      render(
        <QueryClientProvider client={client()}>
          <SettingsCtx.Provider value={{ item: null } as unknown as SettingsCtxValue}>
            <CharGroup tab="render" />
          </SettingsCtx.Provider>
        </QueryClientProvider>,
      );
      await screen.findByText('角色画面未运行，修改将在重启角色画面后生效');
      expect((screen.getByRole('slider', { name: '角色大小' }) as HTMLInputElement).disabled).toBe(true);
    });
  });
});
