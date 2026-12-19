// Character page: switcher row; stage │ motion switches; commit line in the bottom bar; demos and mock-only blocks.
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { CharacterPage } from '../../src/pages/character/Page';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { toast as pushToast } from '../../src/shell/toast';
import { WithQuery } from './withQuery';
import type { AvatarAction, AgenticComplexBridge, CharacterEntry, MmdSyncState, ImportedMotionEntry } from '../../src/bridge/protocol';
import { HeadStrip } from '../../src/pages/character/HeadStrip';
import { Manage } from '../../src/pages/character/Manage';
import { MotionEditDialog } from '../../src/features/character/MotionEditDialog';
import type { MotionLibrary } from '../../src/features/character/useMotionLibrary';
import { useSwitch } from '../../src/pages/character/useSwitch';
import type { ImportState } from '../../src/bridge';
import type { CharacterProfile } from '../../src/domain';
import { CHARACTER_LAYERS, CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { useMotions } from '../../src/pages/character/useMotions';
import { setNavRouter } from '../../src/shell/nav';
import { LookPane } from '../../src/pages/character/LookPane';
import { ModSettings } from '../../src/pages/character/ModSettings';
import { outfitImportWarning } from '../../src/pages/character/labels';
import type { ModSettingRow } from '../../src/pages/character/modSettingsTable';
import { MotionTable, type MotionTableProps } from '../../src/pages/character/MotionTable';
import { useVoiceBinding } from '../../src/pages/character/NameBlock';
import { CharGroup, SizeRow } from '../../src/pages/settings/groups/Character';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { useOutfitImport, type OutfitImport } from '../../src/pages/character/useOutfitImport';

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
  it('draws the roster, the stage and the whole motion table', async () => {
    await mount('&demo=ok');
    // 「全部角色」 bottom left on 总览 pops the heads; its 管理 opens 角色管理 (`?pane=manage`): one row per package, without the keys.
    await screen.findByRole('button', { name: '全部角色' });
    expect(screen.queryByRole('region', { name: '角色管理' })).toBeNull();
    cleanup();
    await mount('&demo=ok&pane=manage');
    const list = await screen.findByRole('region', { name: '角色管理' });
    // A row: head, name, (the in-use mark's word, hidden), version over its install day, what it holds, tags, size, then 导出 and 卸载….
    expect(within(list).getAllByRole('listitem').map((r) => r.textContent)).toEqual([
      '祀JSSPSI进行中1.2.10510.02 装上外观 4 套 · 导入动作 2 个在桌面411 MB导出卸载…',
      '佩丽卡PELICA1.0.309.18 装上外观 1 套276 MB导出卸载…',
      '陈千语CHEN1.1.011.30 装上外观 2 套 · 导入动作 1 个146 MB导出卸载…',
    ]);
    expect(within(list).getAllByRole('button', { name: /^卸载 / })).toHaveLength(3);
    expect(within(list).getByTitle('祀 │ 当前').tagName).toBe('BUTTON');
    expect(within(list).getAllByRole('img', { name: '当前' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '全部角色' })).toBeNull();
    cleanup();
    // The detail pages keep the heads row, without 「全部角色」.
    await mount('&demo=ok&pane=motion');
    const grid = await screen.findByRole('grid', { name: '全部动作' });
    // The selected motion is its row alone: the stage has no 当前动作 band repeating it.
    await waitFor(() => expect(grid.querySelector('[data-motion="nod"]')?.getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByRole('button', { name: '全部角色' })).toBeNull();
    expect(within(screen.getByRole('group', { name: '角色头像' })).getByRole('button', { name: '祀' }).getAttribute('aria-current')).toBe('true');
    // A row: its name, where it comes from, its section and length; when it plays is 开关's.
    expect(grid.querySelector('[data-motion="nod"]')?.textContent).toBe('点头附和自带对话1.6 s');
    expect(grid.textContent).not.toContain('批准之后');
    expect(stage().textContent).not.toContain('批准之后');
    expect(['说话', '反应', '待机', '互动'].every((s) => grid.textContent?.includes(s))).toBe(true);
    // 动作库 lists what can be tried: a motion her behaviour alone plays (走动) is only in 开关.
    expect(grid.querySelector('[data-motion="walk"]')).toBeNull();
    // One that plays on until stopped says so; a new one carries no mark.
    expect(grid.querySelector('[data-motion="idle"]')?.textContent).toContain('持续');
    expect(grid.querySelector('[data-motion="whisper"]')?.textContent).toBe('小声说自带对话2.6 s');
    expect(screen.getByText(/已修改/).textContent).toContain('2');
  });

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

  it('lands on the motion a link names in `row`, selected and scrolled to', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await mount('&pane=motion&row=whisper');
    const grid = await screen.findByRole('grid', { name: '全部动作' });
    await waitFor(() => expect(grid.querySelector('[data-motion="whisper"]')?.getAttribute('aria-selected')).toBe('true'));
    expect(grid.querySelector('[data-motion="nod"]')?.getAttribute('aria-selected')).toBe('false');
    expect(scroll.mock.contexts).toContain(grid.querySelector('[data-motion="whisper"]'));
  });

  it('follows a new `row` while the motion table stays open', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const router = await mount('&pane=motion');
    const grid = await screen.findByRole('grid', { name: '全部动作' });
    await waitFor(() => expect(grid.querySelector('[data-motion="nod"]')?.getAttribute('aria-selected')).toBe('true'));
    await act(async () => void (await router.navigate({ to: '/', search: { still: '1', pane: 'motion', row: 'whisper' } })));
    await waitFor(() => expect(grid.querySelector('[data-motion="whisper"]')?.getAttribute('aria-selected')).toBe('true'));
  });

  it('plays on the desktop and shows the progress on the stage', async () => {
    await mount('&pane=motion');
    await screen.findByRole('grid', { name: '全部动作' });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
    await waitFor(() => expect(within(stage()).getByRole('status').textContent).toContain('点头附和'));
  });

  it('searches names across sections', async () => {
    await mount('&pane=motion');
    const grid = await screen.findByRole('grid', { name: '全部动作' });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索动作' }), { target: { value: '手' } });
    expect([...grid.querySelectorAll('[data-motion]')].map((r) => r.getAttribute('data-motion'))).toEqual(['watch', 'wave']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索动作' }), { target: { value: 'zzz' } });
    expect(grid.querySelectorAll('[data-motion]')).toHaveLength(0);
    expect(grid.textContent).toContain('无匹配动作');
  });

  it('error: says the state read failed and keeps the motion table', async () => {
    await mount('&state=error&pane=motion');
    expect(await screen.findByText(/读取角色状态失败/)).toBeTruthy();
  });
});

describe('角色 page layout', () => {
  it('puts the name block with what she is doing on 总览 only, apart from the selected motion on 动作', async () => {
    await mount();
    await waitFor(() => expect(stage().querySelector('[data-nameplate]')?.textContent).toContain('在桌面上坐着待机'));
    expect(stage().querySelector('[data-nameplate]')?.textContent).toContain('祀');
    cleanup();
    await mount('&pane=motion');
    await waitFor(() => expect(document.querySelector('[data-motion="nod"]')?.getAttribute('aria-selected')).toBe('true'));
    expect(stage().querySelector('[data-nameplate]')).toBeNull();
    expect(stage().textContent).not.toContain('坐着');
  });

  it('the ok demo seeds its unsaved switches on 动作 alone: 总览’s 动作 cell has no unsaved mark', async () => {
    const motionCell = async () => within(await screen.findByRole('navigation', { name: '角色分区' })).getByRole('button', { name: '动作' });
    await mount('&demo=ok');
    expect((await motionCell()).getAttribute('aria-describedby')).toBeNull();
    cleanup();
    await mount('&demo=ok&pane=motion');
    await waitFor(async () => expect((await motionCell()).getAttribute('aria-describedby')).not.toBeNull());
  });

  it('leaves a damaged package out of the heads row; 角色管理 and the 全部角色 pop still list it', async () => {
    await mount('&pane=manage&pkg=damaged');
    const list = await screen.findByRole('region', { name: '角色管理' });
    await waitFor(() => expect(within(list).getByText('未命名角色包')).toBeTruthy());
    const heads = screen.getByRole('group', { name: '角色头像' });
    expect(within(heads).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['祀', '佩丽卡', '陈千语', '导入角色包…']);
    cleanup();
    await mount('&pkg=damaged');
    fireEvent.click(await screen.findByRole('button', { name: '全部角色' }));
    const pop = screen.getByRole('dialog', { name: '全部角色' });
    await waitFor(() => expect(within(pop).getByRole('button', { name: '未命名角色包' }).hasAttribute('disabled')).toBe(true));
  });

  it('reads 这个角色包 in two columns and 人事档案 as 性别, 生日, 种族, 所属 on 总览', async () => {
    await mount('&demo=ok');
    await waitFor(() => expect(stage()?.querySelector('[data-nameplate]')).not.toBeNull());
    const plate = stage().querySelector<HTMLElement>('[data-nameplate]')!;
    await waitFor(() => expect(within(plate).getByRole('region', { name: '人事档案' }).textContent).toBe('人事档案性别女生日9月15日种族未公开所属宏山科学院'));
    expect(within(plate).getByRole('region', { name: '角色包信息' }).textContent).toBe('角色包信息···外观日常声线中文 · si版本1.2.105占用411 MB');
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

  it('shows how to move the camera beside the corner keys, and the 视角方块 only in 开发者模式', async () => {
    try {
      setDevMode(false);
      await mount();
      await screen.findByRole('button', { name: '全部角色' });
      expect(document.querySelector('[data-char-keys]')?.textContent).toContain('拖动转镜头 · 右键平移 · 滚轮缩放');
      expect(screen.queryByRole('group', { name: '视角方块' })).toBeNull();
      await act(async () => setDevMode(true));
      expect(await screen.findByRole('group', { name: '视角方块' })).toBeTruthy();
    } finally {
      localStorage.removeItem('ef.devMode');
    }
  });


  it('draws the draft state, 桌面预览 and 保存 in its own action bar and leaves the shell’s bottom bar empty', async () => {
    const bottom = document.createElement('div');
    document.body.append(bottom);
    const slot = { right: null, action: null, bottom };
    const ui = render(
      <HeaderSlotContext.Provider value={slot}>
        <Operator
          roster={[{ id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: [] }]}
          current="si"
          sw={{ state: { phase: 'idle' }, request: () => {}, retry: () => {}, dismiss: () => {} }}
          offline={false}
          backoff={null}
          onRestart={() => {}}
          actions={MOTIONS}
          motionsError={null}
          onRetryMotions={() => {}}
          charState={null}
          seed={{ stretch: false }}
          toast={() => {}}
        />
      </HeaderSlotContext.Provider>,
      { wrapper: WithQuery },
    );
    const view = ui.container.querySelector('[data-view="operator"]') as HTMLElement;
    const bar = view.querySelector('[data-commit]') as HTMLElement;
    expect(within(bar).getByText(/已修改/).textContent).toContain('1');
    expect(bar.textContent).toContain('伸懒腰 开→关');
    expect(within(bar).getByRole('button', { name: /桌面预览/ })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: '保存' })).toBeTruthy();
    expect(bottom.childElementCount).toBe(0);
    ui.unmount();
    bottom.remove();
  });
});

describe('character · real data', () => {
  it('draws the whole room around her 3D stage when her package has one, and leaves only her shadow to it', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const list = vi.spyOn(bridge.character, 'list');
    list.mockResolvedValue([{ id: 'si', name: '祀', en: 'SI', active: true, voice: false, appearances: [], stage: true }]);
    window.agenticComplex = bridge;
    await mount();
    await screen.findByText('祀');
    const room = () => document.querySelector('[data-training-room]')!;
    expect(room().querySelectorAll('svg line').length).toBeGreaterThan(0);
    expect(room().querySelectorAll('svg path').length).toBeGreaterThan(0);
    expect(room().querySelector('[data-room-shadow]')).toBeNull();
    cleanup();
    list.mockResolvedValue([{ id: 'si', name: '祀', en: 'SI', active: true, voice: false, appearances: [] }]);
    await mount();
    await screen.findByText('祀');
    expect(room().querySelectorAll('svg line').length).toBeGreaterThan(0);
    expect(room().querySelectorAll('svg path').length).toBeGreaterThan(0);
    expect(room().querySelector('[data-room-shadow]')).not.toBeNull();
  });

  it('stands the dance page on the flat light stage ground, without the room’s lattice and floor', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&pane=mmd');
    await waitFor(() => expect(within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name: '舞蹈' }).getAttribute('aria-current')).toBe('page'));
    expect(document.querySelector('[data-training-room]')).toBeNull();
    expect(document.querySelector('[data-page="character"] [data-stub="Ground"]')?.getAttribute('data-tone')).toBe('stage');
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
    expect(screen.queryByText('角色未运行')).toBeNull();
    await push({ state: 'backoff', backoff: 8 });
    expect((await screen.findByText('角色进程未运行')).closest('[role="status"]')?.textContent).toContain('将在 8 秒后重试');
    await push({ state: 'running', backoff: null });
    await waitFor(() => expect(screen.queryByText('角色未运行')).toBeNull());
  });

  it('in 角色管理 the offline row stands once, in the list column under its heading and keys', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const push = pushes(bridge);
    await mount('&pane=manage');
    const manage = await screen.findByRole('region', { name: '角色管理' });
    await push({ state: 'backoff', backoff: 8 });
    await waitFor(() => expect(screen.getAllByText('角色进程未运行')).toHaveLength(1));
    const row = within(manage).getByText('角色进程未运行').closest('[role="status"]')!;
    expect(row.textContent).toContain('将在 8 秒后重试');
    expect(row.compareDocumentPosition(within(manage).getByRole('button', { name: '导入角色包…' })) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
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
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重启角色进程' })));
    // The shell's own sentence for the refusal.
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('未能重启角色：没有数据目录（配置出错）', { severity: 'danger' }));
    expect(pushToast).not.toHaveBeenCalledWith('正在重启角色进程…');
    // A raw error goes to the log only; the toast says it in general words.
    restart.mockRejectedValue({ code: 'invalid_args', detail: 'supervisor target' });
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重启角色进程' })));
    await waitFor(() => expect(pushToast).toHaveBeenLastCalledWith('未能重启角色：操作未能完成', { severity: 'danger' }));
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ detail: 'supervisor target' }));
  });

  it('shows the overview activity only of the character it shows', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    // agentd still reports si's state while the host is on voice_a.
    await bridge.character.switchTo('voice_a');
    await mount();
    await screen.findAllByText('佩丽卡');
    expect(document.querySelector('[data-stage]')?.textContent).not.toContain('坐着');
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

  const strip = (over: Partial<Parameters<typeof HeadStrip>[0]> = {}) =>
    render(<HeadStrip roster={ROSTER} current="si" pending={null} offline={false} importing={false} onPick={noop} {...over} />);

  describe('head strip', () => {
    it('leaves 多选 of 角色管理 on Escape', async () => {
      render(<Manage roster={ROSTER} current="si" pending={null} offline={false} backoff={null} onRestart={noop} onBack={noop} importing={false} onPick={noop} onRemove={noop} />);
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: '多选' })));
      expect(screen.getByRole('toolbar', { name: '多选' })).toBeTruthy();
      await act(async () => void fireEvent.keyDown(document, { key: 'Escape' }));
      expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
    });

    it('puts 导入角色包… and 多选 at the right end of the 全部角色 heading, not on a row of their own', async () => {
      render(<Manage roster={ROSTER} current="si" pending={null} offline={false} backoff={null} onRestart={noop} onBack={noop} importing={false} onPick={noop} onImport={noop} onRemove={noop} />);
      const head = screen.getByRole('heading', { name: '全部角色' }).parentElement!;
      expect(within(head).getAllByRole('button').map((b) => b.textContent)).toEqual(expect.arrayContaining(['导入角色包…', '多选']));
      // 多选 swaps the keys for its own bar; leaving it gives focus back to 多选 in the heading.
      await act(async () => void fireEvent.click(within(head).getByRole('button', { name: '多选' })));
      expect(within(head).queryByRole('button', { name: '导入角色包…' })).toBeNull();
      expect(screen.getByRole('toolbar', { name: '多选' })).toBeTruthy();
      await act(async () => void fireEvent.keyDown(document, { key: 'Escape' }));
      expect(document.activeElement).toBe(within(head).getByRole('button', { name: '多选' }));
    });

    it('says 角色未运行 on a head it cannot switch to while she is not running', () => {
      strip({ offline: true });
      expect(within(screen.getByRole('group', { name: '角色头像' })).getByRole('button', { name: '佩丽卡' }).getAttribute('title')).toBe('角色未运行');
    });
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

  const props: OperatorProps = {
    roster: ROSTER,
    current: 'si',
    sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
    offline: false,
    backoff: null,
    onRestart: noop,
    actions: MOTIONS,
    motionsError: null,
    onRetryMotions: noop,
    charState: null,
    toast: noop,
    pane: 'motion',
  };

  describe('operator', () => {
    it('opens on a motion the table shows when the first playable action is an MMD dance', () => {
      const dance: AvatarAction = { id: 'mmd_a', label: '舞蹈甲', enabled: true, section: 'talk', durationS: 12, playable: true };
      const { container } = render(<Operator {...props} actions={[dance, ...MOTIONS]} />, { wrapper: WithQuery });
      expect(container.querySelector('[data-motion][aria-selected="true"]')?.getAttribute('data-motion')).toBe('nod');
    });

    it('has no 模组设置 for an appearance whose id is an Object member', () => {
      render(<Operator {...props} pane="look" roster={[{ ...ROSTER[0]!, appearances: [{ id: 'constructor', name: '构造', desc: '', kind: 'imported' }] }]} />, { wrapper: WithQuery });
      expect(screen.queryByRole('tab', { name: /模组设置/ })).toBeNull();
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
  const page = () => document.querySelector<HTMLElement>('[data-page="character"]')!;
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

  const si = (layers?: CharacterEntry['layers']): CharacterEntry => ({
    id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [], ...(layers ? { layers } : {}),
  });

  const props: OperatorProps = {
    roster: [si(CHARACTER_LAYERS.map((l) => ({ ...l, visible: true })))],
    current: 'si',
    sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
    offline: false,
    backoff: null,
    onRestart: noop,
    actions: MOTIONS,
    motionsError: null,
    onRetryMotions: noop,
    charState: STATE_WITH_CAUSES,
    toast: noop,
    pane: 'motion',
  };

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

  describe('the room under the stage', () => {
    it('lifts the room floor with the stage when 外观 shows the action bar for unsaved switches', async () => {
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await turn(await switchOf('nod'), false);
      await click(rail('外观'));
      await waitFor(() => expect(stage().dataset.deck).toBe('true'));
      expect(page().dataset.stageSpan).toBe('deck');
    });

    it('marks the page compact when the scene is wide but short, as the scene’s own rules do', async () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const [width, height] = this.dataset.view === 'operator' ? [1280, 520] : [0, 0];
        return { x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height, toJSON: () => ({}) } as DOMRect;
      });
      await mount('&pane=look');
      await waitFor(() => expect(page().hasAttribute('data-compact')).toBe(true));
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

  describe('useLayers', () => {
    const layer = (name: string) => within(screen.getByRole('group', { name: '服装分层' })).getByRole('switch', { name });

    it('sends a second switch only once the first one answers, with every click in it', async () => {
      const pending: Array<() => void> = [];
      const set = vi.spyOn(bridge.avatar, 'setLayers').mockImplementation(() => new Promise<void>((ok) => void pending.push(ok)));
      render(<Operator {...props} pane="look" />, { wrapper: WithQuery });
      await click(screen.getByRole('tab', { name: '分层' }));
      await turn(layer('外套'), false);
      await turn(layer('披风'), false);
      expect(set).toHaveBeenCalledTimes(1);
      await act(async () => pending[0]!());
      expect(set).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenLastCalledWith('si', { hide: ['cape'], show: [] });
      await act(async () => pending[1]!());
      expect(layer('披风').getAttribute('aria-checked')).toBe('false');
      expect(layer('外套').getAttribute('aria-checked')).toBe('false');
    });

    it('shows a layer the menu bar showed again once the roster is read again', async () => {
      await mount('&pane=look');
      await click(await screen.findByRole('tab', { name: '分层' }));
      await turn(layer('外套'), false);
      await waitFor(() => expect(layer('外套').getAttribute('aria-checked')).toBe('false'));
      // The menu bar shows it on the host.
      await act(async () => bridge.avatar.setLayers('si', { hide: [], show: ['coat'] }));
      await rereadOnFocus();
      await waitFor(() => expect(layer('外套').getAttribute('aria-checked')).toBe('true'));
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

    it('says her process is not running in place of a list that never loads', async () => {
      const s = await bridge.app.runtime();
      const stopped = { ...s, character: { ...s.character, shown: null }, processes: { ...s.processes, avatar: { ...s.processes.avatar, state: 'stopped' as const } } };
      vi.spyOn(bridge.app, 'runtime').mockResolvedValue(stopped);
      vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(stopped), noop));
      await mount('&pane=motion');
      expect(await screen.findByText('读取动作失败：角色进程未运行')).toBeTruthy();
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

    it('reads her imported motions again when a motion import from the desktop ends', async () => {
      const pushes: Array<(s: ImportState) => void> = [];
      vi.spyOn(bridge.character, 'onImport').mockImplementation((cb) => (pushes.push(cb), noop));
      const imported = vi.spyOn(bridge.character, 'listImportedMotions');
      await mount('&pane=motion');
      await waitFor(() => expect(imported).toHaveBeenCalled());
      const reads = imported.mock.calls.length;
      const push = (s: ImportState) => act(async () => pushes.forEach((p) => p(s)));
      await push({ running: true, kind: 'motion', title: 'wave', stage: 'write', fraction: 0.5 });
      await push({ running: false, kind: null, title: null, stage: null, fraction: 0 });
      await waitFor(() => expect(imported.mock.calls.length).toBeGreaterThan(reads));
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

    it('shows a saved switch as saved after 动作编排, which took the whole page, is left', async () => {
      const on: Record<string, boolean> = {};
      const actions = bridge.avatar.actions.bind(bridge.avatar);
      vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => (await actions()).map((a) => ({ ...a, enabled: on[a.id] ?? a.enabled })));
      vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(async (_c, switches) => (Object.assign(on, switches), { switches, adjusted: [] }));
      const router = await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await turn(await switchOf('nod'), false);
      await click(screen.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(on).toEqual({ nod: false }));
      await act(async () => void router.navigate({ to: '/', search: (s: Record<string, unknown>) => ({ ...s, pane: 'chain' }) }));
      await act(async () => void router.navigate({ to: '/', search: (s: Record<string, unknown>) => ({ ...s, pane: 'motion' }) }));
      await waitFor(() => expect(row('nod')).not.toBeNull());
      await waitFor(async () => expect((await switchOf('nod')).getAttribute('aria-checked')).toBe('false'));
    });
  });
});

describe('switching characters on the page', () => {
  let bridge: AgenticComplexBridge;
  /** The character the fake host has on the desktop. */
  let who = 'si';

  const NOD = MOTIONS.find((a) => a.id === 'nod')!;
  const B_ONLY: AvatarAction = { id: 'b_only', label: '只有佩丽卡', enabled: true, section: 'talk', durationS: 1, playable: true };
  const IDLE: MmdSyncState = { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 };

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

    it('reads her actions again when the MMD sync after a switch ends, on 角色', async () => {
      let push: (s: MmdSyncState) => void = () => {};
      vi.spyOn(bridge.mmd, 'onSync').mockImplementation((cb) => {
        push = cb;
        return () => {};
      });
      await mount('&pane=motion');
      await waitFor(() => expect(row('nod')).not.toBeNull());
      const reads = vi.mocked(bridge.avatar.actions).mock.calls.length;
      await act(async () => push({ ...IDLE, running: true, character: 'si', total: 1 }));
      await act(async () => push(IDLE));
      await waitFor(() => expect(vi.mocked(bridge.avatar.actions).mock.calls.length).toBeGreaterThan(reads));
    });
  });


  describe('隐藏界面', () => {
    const props: OperatorProps = {
      roster: [
        { id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: [] },
        { id: 'voice_a', name: '佩丽卡', en: 'PELICA', active: false, voice: true, appearances: [] },
      ],
      current: 'si',
      sw: { state: { phase: 'idle' }, request: () => {}, retry: () => {}, dismiss: () => {} },
      offline: false,
      backoff: null,
      onRestart: () => {},
      actions: MOTIONS,
      motionsError: null,
      onRetryMotions: () => {},
      charState: null,
      toast: () => {},
      // 隐藏界面 is on 总览 only.
      pane: 'overview',
      seed: { stretch: false },
    };

    function inShell(p: OperatorProps) {
      const bottom = document.createElement('div');
      document.body.append(bottom);
      const node = (q: OperatorProps) => (
        <HeaderSlotContext.Provider value={{ right: null, action: null, bottom }}>
          <Operator {...q} />
        </HeaderSlotContext.Provider>
      );
      const ui = render(node(p), { wrapper: WithQuery });
      return { bottom, ui, rerender: (q: OperatorProps) => ui.rerender(node(q)) };
    }

    it('has no action bar on 总览; an unsaved switch waits for it on the detail pages', async () => {
      const { bottom, ui, rerender } = inShell(props);
      expect(ui.container.querySelector('[data-commit]')).toBeNull();
      await click(screen.getByRole('button', { name: '隐藏界面' }));
      await click(screen.getByRole('button', { name: '显示界面' }));
      rerender({ ...props, pane: 'look' });
      expect(within(ui.container.querySelector('[data-commit]') as HTMLElement).getByText(/已修改/).textContent).toContain('1');
      expect(bottom.childElementCount).toBe(0);
      bottom.remove();
    });

    it('is not on 角色管理, which shows the list in place of the name block', async () => {
      const { bottom, rerender } = inShell(props);
      expect(screen.queryByRole('region', { name: '角色管理' })).toBeNull();
      rerender({ ...props, pane: 'manage' });
      expect(screen.getByRole('region', { name: '角色管理' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '隐藏界面' })).toBeNull();
      bottom.remove();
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
    const hook = () => renderHook(({ character }) => useOutfitImport(noop, character), { initialProps: { character: 'si' } });

    it('does not carry her banner over to the next character', async () => {
      vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
      const { result, rerender } = hook();
      await act(async () => result.current.run());
      expect(result.current.landed?.id).toBe('imported_field');
      rerender({ character: 'voice_a' });
      expect(result.current.landed).toBeNull();
    });

    it('does not land an import on the character switched to meanwhile', async () => {
      let done!: (r: typeof FIELD) => void;
      vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(new Promise((r) => (done = r)));
      const { result, rerender } = hook();
      act(() => result.current.run());
      rerender({ character: 'voice_a' });
      await act(async () => done(FIELD));
      expect(result.current.landed).toBeNull();
    });

    it('folds the banner away when that appearance is deleted', async () => {
      vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
      vi.spyOn(bridge.character, 'removeOutfit').mockResolvedValue({ ok: true } as never);
      const { result } = hook();
      await act(async () => result.current.run());
      await act(async () => result.current.remove('imported_field', '野外装'));
      expect(result.current.landed).toBeNull();
    });
  });

  describe('外观 · 导入进度', () => {
    it('says 准备中 and 0 %, not Stage 0, on the import cell before the first progress line', () => {
      const importing: ImportState = { running: true, kind: 'outfit', title: 'FieldWear', stage: null, fraction: 0 };
      const outfit: OutfitImport = { state: 'busy', run: noop, remove: noop, removing: false, landed: null, warned: null, dismiss: noop };
      render(
        <LookPane
          tab="look"
          character="si"
          appearances={[]}
          lookId="default"
          onWear={noop}
          layers={[]}
          onLayer={noop}
          onShowAll={noop}
          mods={undefined}
          modsUnreadable={false}
          modsFailed={false}
          ro={null}
          outfit={outfit}
          importing={importing}
          toast={noop}
        />,
      );
      const cell = document.querySelector('[data-stub="FitAdd"]') as HTMLElement;
      expect(cell.getAttribute('aria-busy')).toBe('true');
      expect(cell.textContent).not.toContain('Stage 0');
      expect(cell.textContent).toContain('准备中');
      expect(cell.textContent).toContain('0%');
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

  describe('外观 · 导入提示', () => {
    it('says in words that an EFF mod\'s switches could not be read', () => {
      const idle: ImportState = { running: false, kind: null, title: null, stage: null, fraction: 0 };
      const outfit: OutfitImport = { state: 'idle', run: noop, remove: noop, removing: false, landed: null, warned: null, dismiss: noop };
      render(
        <LookPane
          tab="look"
          character="si"
          appearances={[{ id: 'mod_1', name: '野外装', desc: '', kind: 'imported', warnings: ['eff_controls_unread'] }]}
          lookId="mod_1"
          onWear={noop}
          layers={[]}
          onLayer={noop}
          onShowAll={noop}
          mods={undefined}
          modsUnreadable={false}
          modsFailed={false}
          ro={null}
          outfit={outfit}
          importing={idle}
          toast={noop}
        />,
      );
      const row = within(screen.getByRole('region', { name: '当前穿着：野外装' }));
      fireEvent.click(row.getByRole('button', { name: '1 处导入提示' }));
      expect(within(row.getByRole('list', { name: '「野外装」导入提示' })).getByRole('listitem').textContent).toBe('01未能读取模组的开关配置，当前按全部关闭状态显示且无可用选项');
    });

    it('keeps the worn imported appearance\'s import warnings in its detail, folded until opened, and none for an original one', () => {
      const idle: ImportState = { running: false, kind: null, title: null, stage: null, fraction: 0 };
      const outfit: OutfitImport = { state: 'idle', run: noop, remove: noop, removing: false, landed: null, warned: null, dismiss: noop };
      render(
        <LookPane
          tab="look"
          character="si"
          appearances={[
            { id: 'default', name: '日常', desc: '', kind: 'original' },
            { id: 'mod_1', name: '野外装', desc: '', kind: 'imported', warnings: ['setting_fixed:glow', 'texture_unbound:Tex/14.dds'] },
          ]}
          lookId="mod_1"
          onWear={noop}
          layers={[]}
          onLayer={noop}
          onShowAll={noop}
          mods={undefined}
          modsUnreadable={false}
          modsFailed={false}
          ro={null}
          outfit={outfit}
          importing={idle}
          toast={noop}
        />,
      );
      // The cell of an appearance with import notes carries the pending mark.
      expect(document.querySelector('[data-look="mod_1"] [role="img"][aria-label="有待处理"]')).not.toBeNull();
      expect(document.querySelector('[data-look="default"] [role="img"][aria-label="有待处理"]')).toBeNull();
      // Wardrobe cells: the source bar (own or imported) and the tick on the one she wears.
      const card = (id: string) => document.querySelector<HTMLElement>(`[data-look="${id}"] [data-stub="FitCell"]`)!;
      expect(card('default').getAttribute('data-source')).toBe('own');
      expect(card('mod_1').getAttribute('data-source')).toBe('imported');
      expect(card('mod_1').querySelector('[data-tick]')).not.toBeNull();
      expect(card('default').querySelector('[data-tick]')).toBeNull();
      const row = within(screen.getByRole('region', { name: '当前穿着：野外装' }));
      const fold = row.getByRole('button', { name: '2 处导入提示' });
      expect(fold.getAttribute('aria-expanded')).toBe('false');
      expect(row.queryByRole('list', { name: '「野外装」导入提示' })).toBeNull();
      fireEvent.click(fold);
      const items = () => within(row.getByRole('list', { name: '「野外装」导入提示' })).getAllByRole('listitem').map((li) => li.textContent);
      expect(items()).toEqual(['01该开关已在模组中固定，不支持切换', `02${outfitImportWarning('texture_unbound:Tex/14.dds')}`]);
      fireEvent.click(fold);
      expect(row.queryByRole('list', { name: '「野外装」导入提示' })).toBeNull();
      fireEvent.click(fold);
      expect(items()).toHaveLength(2);
    });
  });

  describe('设置 · 画面 · 大小 sits on 画面 only', () => {
    it('draws 角色大小 atop 画质与性能 on 画面 with an avatar host, and not on 行为', async () => {
      const ui = render(
        <QueryClientProvider client={client()}>
          <CharGroup tab="render" />
        </QueryClientProvider>,
      );
      await screen.findByRole('switch', { name: '景深效果' });
      const sections = [...document.querySelectorAll('section[aria-label]')].map((s) => s.getAttribute('aria-label'));
      expect(sections[0]).toBe('画质与性能');
      expect(document.querySelector('section[aria-label="画质与性能"] [data-stub="SRow"]')!.id).toBe('set-look-scale');
      ui.rerender(
        <QueryClientProvider client={client()}>
          <CharGroup tab="behavior" />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(screen.queryByRole('slider', { name: '角色大小' })).toBeNull());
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
          <CharGroup tab="render" />
        </QueryClientProvider>,
      );
      await screen.findByText('角色进程未运行，修改将在重启角色进程后生效');
      expect((screen.getByRole('slider', { name: '角色大小' }) as HTMLInputElement).disabled).toBe(true);
    });
  });

  describe('设置 › 画面 · deep link', () => {
    it('brings the linked row into view once, not again after each save', async () => {
      setDevMode(false);
      const into = vi.fn();
      Element.prototype.scrollIntoView = into;
      const save = vi.spyOn(bridge.settings, 'save');
      try {
        render(
          <QueryClientProvider client={client()}>
            <SettingsCtx.Provider value={{ item: 'rnd.dof' } as SettingsCtxValue}>
              <CharGroup tab="render" />
            </SettingsCtx.Provider>
          </QueryClientProvider>,
        );
        await screen.findByRole('switch', { name: '景深效果' });
        await waitFor(() => expect(into).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('switch', { name: '景深效果' }));
        await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.dof': 'closeup' }));
        await waitFor(() => expect(screen.getByRole('switch', { name: '景深效果' }).getAttribute('aria-checked')).toBe('true'));
        expect(into).toHaveBeenCalledTimes(1);
      } finally {
        delete (Element.prototype as Partial<Element>).scrollIntoView;
        localStorage.removeItem('ef.devMode');
      }
    });
  });

  describe('名字块 · 语音绑定', () => {
    it('reads her voice again after a failed read', async () => {
      const req = vi.spyOn(bridge.agentd, 'request').mockRejectedValueOnce({ code: 'unavailable' });
      const { result, rerender } = renderHook(({ on }) => useVoiceBinding('si', on), { initialProps: { on: true }, wrapper: WithQuery });
      await waitFor(() => expect(req).toHaveBeenCalledTimes(1));
      await act(async () => {});
      req.mockResolvedValue({ status: 200, body: { voice: { voice_id: 'v_si', language: 'zh' } } } as never);
      rerender({ on: false });
      rerender({ on: true });
      await waitFor(() => expect(result.current).toEqual({ voiceId: 'v_si', language: 'zh' }));
    });
  });

  describe('模组设置 · 类别', () => {
    const row = (id: string, category: ModSettingRow['category']): ModSettingRow => ({ id, name: id, category, default: 0, values: [{ value: 0, name: '一' }, { value: 1, name: '二' }, { value: 2, name: '三' }] });

    it('marks the first chip when the new appearance has no category the old one was on', async () => {
      Element.prototype.scrollIntoView = vi.fn();
      try {
        const at = (id: string, settings: ModSettingRow[]) => <ModSettings character="si" appearance={{ id, name: id }} settings={settings} ro={null} toast={noop} />;
        const ui = render(at('a', [row('coat', 'clothing'), row('tail', 'hair')]));
        const chips = () => within(screen.getByRole('group', { name: '跳到类别' })).getAllByRole('button');
        await waitFor(() => expect(chips()).toHaveLength(2));
        fireEvent.click(chips()[1]!);
        expect(chips()[1]!.getAttribute('aria-pressed')).toBe('true');
        ui.rerender(at('b', [row('coat', 'clothing'), row('glow', 'color')]));
        expect(chips().map((c) => c.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
      } finally {
        delete (Element.prototype as Partial<Element>).scrollIntoView;
      }
    });
  });

  describe('动作库 · 导入 filter', () => {
    const a = MOTIONS[0]!;
    const imp: ImportedMotionEntry = { id: a.id, clip: `imported_${a.id}`, title: a.label, format: 'bvh', durationS: 2, hasBgm: false, createdAt: null, warnings: [] };
    const at = (imported: Record<string, ImportedMotionEntry>) => {
      const p: MotionTableProps = {
        groups: [{ key: 'idle', name: '待机', rows: MOTIONS.slice(0, 3).map((x, i) => ({ a: x, no: String(i + 1) })) }],
        sel: '',
        onSel: noop,
        offline: false,
        lock: false,
        library: { character: 'si', byId: imported, rename: noop, remove: noop, busy: false, error: null, refetch: noop },
      };
      return <MotionTable {...p} />;
    };

    it('stays off after the last imported row goes and a new one comes', () => {
      const ui = render(at({ [a.id]: imp }));
      fireEvent.click(screen.getByRole('radio', { name: '导入' }));
      expect(screen.getByRole('radio', { name: '导入' }).getAttribute('aria-checked')).toBe('true');
      ui.rerender(at({}));
      ui.rerender(at({ [a.id]: imp }));
      expect(screen.getByRole('radio', { name: '导入' }).getAttribute('aria-checked')).toBe('false');
    });
  });
});
