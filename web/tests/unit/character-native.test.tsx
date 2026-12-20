import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, SettingsSaveResult } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast } from '../../src/shell/toast';
import { isDisabled } from './dom';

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

/** The developer quality rows live in 设置 › 画面's 自定义, open from the start (开发者模式 is on in tests). */
const tune = () => mount('&group=render', SettingsPage);

const click = (el: Element) => act(async () => void fireEvent.click(el));
/** 导入 opened from 动作's 「导入动作…」 imports motions only. */
const motionImport = async () => {
  await mount('&pane=motion');
  await click(await screen.findByRole('button', { name: '导入…' }));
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

  it('a failed read says why instead of showing made-up values', async () => {
    vi.spyOn(bridge.settings, 'read').mockRejectedValue({ code: 'config_unreadable', detail: 'config.json' });
    await mount('&group=render', SettingsPage);
    expect(await screen.findByText(/未能读取设置/)).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '自阴影精度' })).toBeNull();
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
    expect(isDisabled(importKey())).toBe(true);
    await act(async () => finish({ ok: true, action: { id: 'vmd_dance', title: '极乐净土', durationS: 12.5, hasBgm: false, format: 'vmd', warnings: [] } }));
    expect(isDisabled(importKey())).toBe(false);
    expect(line()).toBe('已导入「极乐净土」（VMD）');
    await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(reads));
  });
});
