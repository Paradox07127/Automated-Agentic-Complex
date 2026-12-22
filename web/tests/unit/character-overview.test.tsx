import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { Layout } from '../../src/shell/Layout';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';

let bridge: AgenticComplexBridge;
/** The page's query client, as the last mount made it. */
let client: QueryClient;

async function mount(search = '') {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '角色分区' });
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('角色页 · 总览', () => {
  it('asks to switch at once when a head in the strip is clicked', async () => {
    const to = vi.spyOn(bridge.character, 'switchTo');
    await mount();
    const heads = screen.getByRole('group', { name: '角色头像' });
    expect(within(heads).getByRole('button', { name: '祀' }).getAttribute('aria-current')).toBe('true');
    await click(within(heads).getByRole('button', { name: '佩丽卡' }));
    // useSwitch asks first; confirming calls the shell.
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('佩丽卡');
    expect(to).not.toHaveBeenCalled();
  });

  it.each(['Escape', '取消'])('returns focus to the uninstall key after dismissing uninstall with %s', async (dismiss) => {
    const remove = vi.spyOn(bridge.character, 'removePackage');
    await mount();
    await click(screen.getByRole('button', { name: '全部角色' }));
    await click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
    const list = within(await screen.findByRole('region', { name: '角色管理' }));
    const uninstall = list.getByRole('button', { name: '卸载 佩丽卡' });
    uninstall.focus();
    await click(uninstall);
    const confirm = screen.getByRole('alertdialog', { name: '卸载 佩丽卡？' });
    expect(confirm.querySelector('[data-part="alarm"]')?.textContent).toBe('角色包将从本机永久删除，无法恢复');
    expect(confirm.contains(document.activeElement)).toBe(true);
    if (dismiss === 'Escape') {
      await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    } else {
      await click(within(confirm).getByRole('button', { name: dismiss }));
    }
    expect(screen.queryByRole('dialog', { name: '卸载 佩丽卡？' })).toBeNull();
    expect(document.activeElement).toBe(uninstall);
    expect(remove.mock.calls.filter(([request]) => typeof request === 'string')).toEqual([]);
  });

  it('says so when the uninstall cleanup check fails instead of dropping the failure', async () => {
    const remove = vi.spyOn(bridge.character, 'removePackage').mockRejectedValue({ code: 'internal_error', detail: 'internal_error' });
    render(<ToastHost />);
    await mount();
    await waitFor(() => expect(remove).toHaveBeenCalledWith({ recover: true }));
    expect(await screen.findByText(/^未能读取卸载清理进度：/)).toBeTruthy();
  });

  /** removePackage answers catalog_changed for every uninstall; the roster's next read waits for `settle`. */
  async function changedOnUninstall() {
    const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request) =>
      typeof request === 'string' ? { ok: false, reason: 'catalog_changed' } : { ok: true, cleanups: [] });
    const roster = await bridge.character.list();
    const list = vi.spyOn(bridge.character, 'list');
    render(<ToastHost />);
    await mount('&pane=manage');
    const manage = within(await screen.findByRole('region', { name: '角色管理' }));
    await act(async () => {});
    const reads = list.mock.calls.length;
    let settle!: { ok: (r: typeof roster) => void; fail: (e: unknown) => void };
    list.mockImplementation(() => new Promise((ok, fail) => { settle = { ok, fail }; }));
    // Every uninstall but the cleanup recovery's.
    const removals = () => remove.mock.calls.filter(([request]) => typeof request === 'string' || (request as { recover?: boolean }).recover !== true);
    return { roster, list, reads, manage, settle: () => settle, removals };
  }
  /** The toast queue is the window's and outlives a test: count what this one adds. */
  const toasts = (text: string | RegExp) => screen.queryAllByText(text).length;
  const CHANGED = '角色目录已更新并重新加载，请再次确认卸载操作。';
  const locked = (b: HTMLElement) => b.getAttribute('aria-disabled') === 'true';

  it('reads the roster again when an uninstall finds the catalog changed, locks uninstall until it is read, then says so and asks anew', async () => {
    const { roster, list, reads, manage, settle, removals } = await changedOnUninstall();
    const before = toasts(CHANGED);
    await click(manage.getByRole('button', { name: '卸载 佩丽卡' }));
    await click(within(screen.getByRole('alertdialog', { name: '卸载 佩丽卡？' })).getByRole('button', { name: '卸载' }));
    await waitFor(() => expect(list.mock.calls.length).toBe(reads + 1));
    expect(toasts(CHANGED)).toBe(before);
    expect(locked(manage.getByRole('button', { name: '卸载 陈千语' }))).toBe(true);
    await act(async () => settle().ok(roster.map((c) => (c.id === 'voice_a' ? { ...c, name: '示例丁' } : c))));
    await waitFor(() => expect(toasts(CHANGED)).toBe(before + 1));
    const fresh = manage.getByRole('button', { name: '卸载 示例丁' });
    expect(locked(fresh)).toBe(false);
    await click(fresh);
    expect(screen.getByRole('alertdialog', { name: '卸载 示例丁？' })).toBeTruthy();
    expect(list.mock.calls.length).toBe(reads + 1);
    expect(removals()).toEqual([['voice_a', false]]);
  });

  it('sums a batch up only once the roster is read again after catalog_changed, and says when that read failed', async () => {
    for (const read of ['ok', 'fail'] as const) {
      const { roster, list, reads, manage, settle, removals } = await changedOnUninstall();
      const before = toasts(/^已卸载 0\/2 个角色/);
      await click(manage.getByRole('button', { name: '多选' }));
      for (const name of ['佩丽卡', '陈千语']) await click(manage.getByRole('checkbox', { name }));
      await click(manage.getByRole('button', { name: '卸载所选' }));
      await click(within(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' })).getByRole('button', { name: '卸载 2 个' }));
      await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
      expect(toasts(/^已卸载 0\/2 个角色/)).toBe(before);
      expect(locked(manage.getByRole('button', { name: '卸载所选' }))).toBe(true);
      await act(async () => (read === 'ok' ? settle().ok(roster) : settle().fail({ code: 'failed', detail: 'catalog gone' })));
      const reason = read === 'ok' ? CHANGED : '角色目录已更新，但未能重新加载。';
      expect(await screen.findByText(`已卸载 0/2 个角色；佩丽卡：${reason}；陈千语：${reason}`)).toBeTruthy();
      expect(removals()).toEqual([['voice_a', false], ['cedar', false]]);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('a batch\'s reread after catalog_changed waits for the roster read that replaced it on the way', async () => {
    const { roster, list, reads, manage, settle } = await changedOnUninstall();
    const before = toasts(/^已卸载 0\/2 个角色/);
    await click(manage.getByRole('button', { name: '多选' }));
    for (const name of ['佩丽卡', '陈千语']) await click(manage.getByRole('checkbox', { name }));
    await click(manage.getByRole('button', { name: '卸载所选' }));
    await click(within(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' })).getByRole('button', { name: '卸载 2 个' }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    const out = list.mock.calls.length;
    // Another change to the roster (a switch, a look) reads it again while the reread is out.
    await act(async () => void client.invalidateQueries({ queryKey: ['character', 'list'] }));
    expect(list.mock.calls.length).toBe(out + 1);
    await act(async () => {});
    expect(toasts(/^已卸载 0\/2 个角色/)).toBe(before);
    expect(locked(manage.getByRole('button', { name: '卸载所选' }))).toBe(true);
    const sum = `已卸载 0/2 个角色；佩丽卡：${CHANGED}；陈千语：${CHANGED}`;
    const told = toasts(sum);
    await act(async () => settle().ok(roster.map((c) => (c.id === 'voice_a' ? { ...c, name: '示例丁' } : c))));
    await waitFor(() => expect(toasts(sum)).toBe(told + 1));
    expect(manage.getAllByText('示例丁').length).toBeGreaterThan(0);
  });

  it('hides the page around her from the preview key; the back key top left or Esc brings it back', async () => {
    await mount();
    const op = document.querySelector('[data-view="operator"]') as HTMLElement;
    await click(screen.getByRole('button', { name: '隐藏界面' }));
    expect(op.hasAttribute('data-bare')).toBe(true);
    const keys = document.querySelector('[data-char-keys]') as HTMLElement;
    expect(keys.textContent).toContain('祀');
    await click(within(keys).getByRole('button', { name: '显示界面' }));
    expect(op.hasAttribute('data-bare')).toBe(false);
    await click(screen.getByRole('button', { name: '隐藏界面' }));
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(op.hasAttribute('data-bare')).toBe(false);
  });

  it('hides her from the desktop from the package menu, which then no longer offers it', async () => {
    const visible = vi.spyOn(bridge.avatar, 'setVisible');
    const pushes: ((a: Awaited<ReturnType<typeof bridge.avatar.state>>) => void)[] = [];
    vi.spyOn(bridge.avatar, 'onState').mockImplementation((cb) => (pushes.push(cb), () => {}));
    await mount();
    expect(await screen.findByText('在桌面上')).toBeTruthy();
    await click(await screen.findByRole('button', { name: '角色包操作' }));
    await click(screen.getByRole('menuitem', { name: '隐藏角色' }));
    expect(visible).toHaveBeenCalledWith(false);
    const now = await bridge.avatar.state();
    await act(async () => pushes.forEach((push) => push(now)));
    await waitFor(() => expect(screen.queryByText('在桌面上')).toBeNull());
    await click(screen.getByRole('button', { name: '角色包操作' }));
    expect(screen.queryByRole('menuitem', { name: '隐藏角色' })).toBeNull();
  });

  it('takes the shell\'s top with the rest while only she is shown, keeps a strip to drag the window by, ⌘K and Esc', async () => {
    stubMatchMedia();
    const root = createRootRoute({ component: Layout });
    const routeTree = root.addChildren([createRoute({ getParentRoute: () => root, path: 'character', component: CharacterPage })]);
    const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/character?still=1'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('group', { name: '角色头像' });
    const ornaments = () => document.querySelector('[data-page="character"] > [data-stub="DecoLayer"]')?.getAttribute('data-tone');
    expect(ornaments()).toBe('paper');
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy();
    expect(document.querySelector('[data-window-drag]')).toBeNull();
    await click(screen.getByRole('button', { name: '隐藏界面' }));
    expect(ornaments()).toBe('paper');
    expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    expect(screen.queryByRole('group', { name: '角色头像' })).toBeNull();
    expect(document.querySelector('[data-window-drag]')).not.toBeNull();
    act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
    expect(await screen.findByRole('combobox', { name: '命令' })).toBeTruthy();
    act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
    expect(screen.queryByRole('combobox', { name: '命令' })).toBeNull();
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(router.state.location.pathname).toBe('/character');
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy();
    expect(await screen.findByRole('group', { name: '角色头像' })).toBeTruthy();
    expect(document.querySelector('[data-window-drag]')).toBeNull();
  });
});
