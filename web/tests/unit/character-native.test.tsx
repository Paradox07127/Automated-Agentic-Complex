// Character page on the native ops: avatar.actions, avatar.onStats, settings.* (rnd.* / beh.*), supervisor backoff, switch and import receipts.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, SettingsSaveResult } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DEMO_SCHEMA } from '../../src/mock/settings';
import { CharacterPage } from '../../src/pages/character/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast } from '../../src/shell/toast';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;
const toasts = () => vi.mocked(pushToast).mock.calls.map((c) => c[0]);

function install(over: Partial<AgenticComplexBridge> = {}) {
  bridge = { ...createFakeBridge({ surface: 'main', still: true }), ...over };
  window.agenticComplex = bridge;
}

async function mount(search = '', component: RouteComponent = CharacterPage) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('[data-page], [data-group]')).not.toBeNull());
}

/** The developer quality rows live on 设置 › 画面 (开发者模式 is on in tests). */
const tune = () => mount('&group=render', SettingsPage);

const click = (el: Element) => act(async () => void fireEvent.click(el));
/** 导入 opened from 动作's 「导入动作…」 imports motions only. */
const motionImport = async () => {
  await mount('&pane=motion');
  await click(await screen.findByRole('button', { name: '导入动作…' }));
};
const importKey = () => screen.getByRole('button', { name: /^导入(动作|中)…/ }) as HTMLButtonElement;

beforeEach(() => {
  vi.mocked(pushToast).mockClear();
  install();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('motions', () => {
  it('waits for a late avatar.actions() instead of showing the empty section', async () => {
    const real = bridge.avatar.actions.bind(bridge.avatar);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => (await gate, real()));
    await mount('&pane=motion');
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: '读取中' })).toBeNull());
    expect(screen.queryByText('这个分区没有启用的动作')).toBeNull();
    // The table's place holds a skeleton; the page's one 读取中 is gone from the header.
    expect(document.querySelector('[data-stub="Skel"]')).not.toBeNull();
    await act(async () => release());
    expect((await screen.findAllByText('点头附和')).length).toBeGreaterThan(0);
    expect(screen.queryByText('这个分区没有启用的动作')).toBeNull();
  });

  it('a failed avatar.actions() says why and retries', async () => {
    const real = bridge.avatar.actions.bind(bridge.avatar);
    const actions = vi.spyOn(bridge.avatar, 'actions').mockRejectedValueOnce({ code: 'not_ready', detail: 'avatar' });
    await mount('&pane=motion');
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: '读取中' })).toBeNull());
    expect(screen.queryByText('这个分区没有启用的动作')).toBeNull();
    const bar = await screen.findByRole('alert');
    expect(bar.textContent).toContain('读取动作失败');
    expect(screen.queryByText('这个分区没有启用的动作')).toBeNull();
    actions.mockImplementation(real);
    await click(within(bar).getByRole('button', { name: /重试/ }));
    expect((await screen.findAllByText('点头附和')).length).toBeGreaterThan(0);
  });
});

describe('render settings (rnd.*)', () => {
  it('shows only schema rows with schema options and saves each change by option value through settings.save', async () => {
    const save = vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'avatar', notApplied: [] });
    await tune();
    const shadow = await screen.findByRole('radiogroup', { name: '自阴影精度' });
    expect(within(shadow).getAllByRole('radio').map((r) => r.textContent)).toEqual(['极高（2048）', '高（1024）', '中（512）']);
    const aa = screen.getByRole('button', { name: '画面增强' });
    expect(aa.textContent).toBe('时域 TAA');
    await click(aa);
    const picks = screen.getByRole('listbox', { name: '画面增强' });
    expect(within(picks).getAllByRole('option').map((o) => o.textContent)).toEqual(['超采样 SSAA', '时域 TAA', '关闭']);
    await click(within(picks).getByRole('option', { name: '超采样 SSAA' }));
    expect(save).toHaveBeenLastCalledWith({ 'rnd.aa': 'ssaa' });
    await click(within(shadow).getByRole('radio', { name: '中（512）' }));
    expect(save).toHaveBeenLastCalledWith({ 'rnd.shadow': '512' });
    const texture = screen.getByRole('button', { name: '纹理过滤' });
    expect(texture.textContent).toBe('4×');
    await click(texture);
    const levels = screen.getByRole('listbox', { name: '纹理过滤' });
    expect(within(levels).getAllByRole('option').map((o) => o.textContent)).toEqual(['原作', '2×', '4×', '8×', '16×']);
    await click(within(levels).getByRole('option', { name: '8×' }));
    expect(save).toHaveBeenLastCalledWith({ 'rnd.texture': '8' });
    expect(toasts()).toEqual(['已保存 │ 正在重载角色进程', '已保存 │ 正在重载角色进程', '已保存 │ 正在重载角色进程']);
  });

  it('says the save was refused in fixed Chinese, logs the shell error and keeps the saved value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(bridge.settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'authored: The file couldn’t be saved.' } as SettingsSaveResult);
    await tune();
    const shadow = await screen.findByRole('radiogroup', { name: '自阴影精度' });
    await click(within(shadow).getByRole('radio', { name: '中（512）' }));
    expect(toasts()).toEqual(['未能保存「自阴影精度」：桌面端没有接受这次修改']);
    expect(warn.mock.calls.flat().join(' ')).toContain('authored: The file couldn’t be saved.');
    expect(within(shadow).getByRole('radio', { name: '高（1024）' }).getAttribute('aria-checked')).toBe('true');
  });

  it('drops a control the schema does not have', async () => {
    vi.spyOn(bridge.settings, 'schema').mockResolvedValue(DEMO_SCHEMA.filter((r) => r.id !== 'rnd.sharpen'));
    await tune();
    await screen.findByRole('radiogroup', { name: '自阴影精度' });
    expect(screen.queryByText('锐化')).toBeNull();
    expect(screen.getByText('画面增强')).toBeTruthy();
  });

  it('a failed read says why instead of showing made-up values', async () => {
    vi.spyOn(bridge.settings, 'read').mockRejectedValue({ code: 'config_unreadable', detail: 'config.json' });
    await tune();
    expect(await screen.findByText(/未能读取设置/)).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '自阴影精度' })).toBeNull();
  });
});

describe('offline note', () => {
  it('says the supervisor backoff from the runtime', async () => {
    const s = await bridge.app.runtime();
    const backoff = { ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state: 'backoff' as const, pid: null, backoff: 8 } } };
    vi.spyOn(bridge.app, 'runtime').mockResolvedValue(backoff);
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(backoff), () => {}));
    await mount();
    expect((await screen.findByText(/将在 8 秒后重试/)).closest('[role="status"]')?.textContent).toContain('将在 8 秒后重试');
  });
});

describe('import receipts', () => {
  it('has 导入角色 in 角色管理 only, not on either 导入 pane nor in the heads row', async () => {
    await mount('&pane=look');
    expect(screen.queryByRole('button', { name: '导入角色' })).toBeNull();
    // 外观's 「导入外观…」 opens the 导入 pane for outfit mods only.
    await click(await screen.findByRole('button', { name: '导入外观…' }));
    await screen.findByRole('heading', { name: '导入外观模组' });
    expect(screen.queryByRole('button', { name: '导入角色' })).toBeNull();
    cleanup();
    // The 动作 导入 tab imports motions only.
    await mount('&pane=import');
    await screen.findByRole('region', { name: '动作' });
    expect(screen.queryByRole('region', { name: '角色' })).toBeNull();
    expect(screen.queryByRole('button', { name: '导入角色' })).toBeNull();
    cleanup();
    await mount();
    expect(screen.queryByRole('button', { name: '导入角色包' })).toBeNull();
    await click(await screen.findByRole('button', { name: '全部角色' }));
    await click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
    expect(within(await screen.findByRole('region', { name: '角色管理' })).getByRole('button', { name: '导入角色包…' })).toBeTruthy();
  });

  it('says each import outcome in Chinese; cancelling is not an error', async () => {
    const imp = vi.spyOn(bridge.character, 'importPackage');
    // The first check finds one new package, whose install follows without a confirm.
    const found = { ok: true, token: 't', candidates: [{ index: 0, source: '/p/a', file: 'a', id: 'a', name: '甲', incomingVersion: '1.0.0', installedVersion: null, relation: 'new' }] };
    const installed = { ok: true, results: [{ index: 0, source: '/p/a', name: '甲', id: 'a', outcome: 'installed' }] };
    imp.mockResolvedValueOnce(found as never).mockResolvedValueOnce(installed as never).mockResolvedValueOnce({ ok: false, reason: 'cancelled' })
      .mockResolvedValueOnce({ ok: false, reason: '未配置 Metal 宿主可执行文件' }).mockResolvedValueOnce({ ok: false, reason: 'bundle hash mismatch' });
    await mount();
    await click(await screen.findByRole('button', { name: '全部角色' }));
    await click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
    const list = within(await screen.findByRole('region', { name: '角色管理' }));
    for (let i = 0; i < 4; i++) await click(list.getByRole('button', { name: '导入角色包…' }));
    expect(toasts()).toEqual(['成功 1、跳过 0、失败 0', '已取消导入', '导入未完成：未配置 Metal 宿主可执行文件', '导入未完成：导入流程没有完成这项操作，查看日志里的详情']);
    expect(vi.mocked(pushToast).mock.calls[1]?.[1]?.severity).toBeUndefined();
  });
});

describe('motion import', () => {
  const line = () => document.querySelector('[data-motion-import]')?.textContent ?? '';

  it('says 导入中… and stays disabled while the import runs, then names the action and refetches the motions', async () => {
    let finish: (r: Awaited<ReturnType<AgenticComplexBridge['character']['importMotion']>>) => void = () => {};
    vi.spyOn(bridge.character, 'importMotion').mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const actions = vi.spyOn(bridge.avatar, 'actions');
    await motionImport();
    await waitFor(() => expect(actions).toHaveBeenCalled());
    const reads = actions.mock.calls.length;
    await click(importKey());
    expect(importKey().textContent).toContain('导入中…');
    expect(importKey().disabled).toBe(true);
    await act(async () => finish({ ok: true, action: { id: 'vmd_dance', title: '极乐净土', durationS: 12.5, hasBgm: false, format: 'vmd', warnings: [] } }));
    expect(importKey().disabled).toBe(false);
    expect(line()).toBe('已导入「极乐净土」（VMD）');
    await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(reads));
  });

  it('says each failure in Chinese and shows the detail of an internal one', async () => {
    vi.spyOn(bridge.character, 'importMotion')
      .mockResolvedValueOnce({ ok: false, reason: 'too_many_actions', detail: 'si already has 192 action rows' })
      .mockResolvedValueOnce({ ok: false, reason: 'internal', detail: 'unknown_character: cedar' });
    await motionImport();
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    expect(line()).toBe('导入没有完成动作数量已达上限（192 条），出错');
    await click(importKey());
    expect(line()).toBe('导入没有完成unknown_character: cedar，出错');
  });

  it('names the format and counts the warnings of a non-VMD import', async () => {
    vi.spyOn(bridge.character, 'importMotion').mockResolvedValueOnce({ ok: true, action: { id: 'bvh_walk', title: 'walk', durationS: 3, hasBgm: false, format: 'bvh', warnings: ['fingers_rest'] } });
    await motionImport();
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    expect(line()).toContain('（BVH）');
    expect(line()).toContain('有 1 条提示');
  });

  it('a cancelled pick says nothing', async () => {
    vi.spyOn(bridge.character, 'importMotion').mockResolvedValueOnce({ ok: true, action: { id: 'vmd_dance', title: '极乐净土', durationS: 12.5, hasBgm: false, format: 'vmd', warnings: [] } }).mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    await motionImport();
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    await click(importKey());
    expect(document.querySelector('[data-motion-import]')).toBeNull();
    expect(toasts()).toEqual([]);
  });

  it('drops the last result as soon as the next import starts', async () => {
    let finish: (r: Awaited<ReturnType<AgenticComplexBridge['character']['importMotion']>>) => void = () => {};
    vi.spyOn(bridge.character, 'importMotion')
      .mockResolvedValueOnce({ ok: false, reason: 'too_many_actions', detail: '' })
      .mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await motionImport();
    await click(importKey());
    expect(line()).toContain('导入没有完成');
    await click(importKey());
    expect(document.querySelector('[data-motion-import]')).toBeNull();
    await act(async () => finish({ ok: false, reason: 'cancelled' }));
  });

  it('plays an imported action with BGM at 1× only', async () => {
    const real = bridge.avatar.actions.bind(bridge.avatar);
    vi.spyOn(bridge.character, 'importMotion').mockResolvedValueOnce({ ok: true, action: { id: 'vmd_dance', title: '极乐净土', durationS: 12.5, hasBgm: true, format: 'vmd', warnings: [] } });
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [...(await real()), { id: 'vmd_dance', label: '极乐净土', enabled: true, section: 'idle', durationS: 12.5, playable: true }]);
    vi.spyOn(bridge.character, 'listImportedMotions').mockResolvedValue({
      ok: true,
      motions: [{ id: 'vmd_dance', clip: 'imported_vmd_dance', title: '极乐净土', format: 'vmd', durationS: 12.5, hasBgm: true, createdAt: null, warnings: [] }],
    });
    await motionImport();
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    await click(screen.getByRole('tab', { name: '动作表' }));
    await waitFor(() => expect(document.querySelector('[data-motion="vmd_dance"]')).not.toBeNull());
    await click(document.querySelector('[data-motion="vmd_dance"] button')!);
    const speed = screen.getByRole('radiogroup', { name: '播放速度' });
    expect(within(speed).getByRole('radio', { name: '1×' }).getAttribute('aria-checked')).toBe('true');
    expect(within(speed).getAllByRole('radio').every((r) => (r as HTMLButtonElement).disabled)).toBe(true);
  });
});
