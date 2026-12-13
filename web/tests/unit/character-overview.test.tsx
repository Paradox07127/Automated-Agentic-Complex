// 角色页总览：默认（无参数、`?pane=overview`）是总览；左侧头像条点头像直接请求换人；最右竖栏写 URL 参数；舞台元素仍带 data-preview-stage。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

let bridge: AgenticComplexBridge;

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
const rail = (name: string) => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name });
/** The page's own params; a jump adds the shell's `focus`. */
const params = (router: Awaited<ReturnType<typeof mount>>) => Object.fromEntries([...new URLSearchParams(router.state.location.searchStr)].filter(([k]) => ['pane', 'tab', 'view', 'row'].includes(k)));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('角色页 · 总览', () => {
  it('opens on 总览 without params, for ?pane=overview and for a pane it does not know', async () => {
    for (const search of ['', '&pane=overview', '&pane=nope']) {
      await mount(search);
      expect(rail('总览').getAttribute('aria-current')).toBe('page');
      expect(document.querySelector('[data-view="operator"]')?.getAttribute('data-mode')).toBe('overview');
      expect(screen.queryByRole('tablist', { name: '角色页签' })).toBeNull();
      expect(screen.queryByRole('grid', { name: '全部动作' })).toBeNull();
      cleanup();
    }
  });

  it('keeps the live preview stage element, with no control inside it but the view cube', async () => {
    await mount();
    const stage = document.querySelector('[data-preview-stage]') as HTMLElement;
    expect(stage).not.toBeNull();
    expect(stage.closest('[data-character-preview]')).not.toBeNull();
    expect(within(stage).queryAllByRole('button').filter((b) => !b.closest('[aria-label="视角方块"]'))).toEqual([]);
    expect(document.querySelector('[data-stage]')?.textContent).toContain('示例乙');
  });

  it('asks to switch at once when a head in the strip is clicked', async () => {
    const to = vi.spyOn(bridge.character, 'switchTo');
    await mount();
    const heads = screen.getByRole('group', { name: '角色头像' });
    expect(within(heads).getByRole('button', { name: '示例乙' }).getAttribute('aria-current')).toBe('true');
    await click(within(heads).getByRole('button', { name: '示例甲' }));
    // useSwitch asks first; confirming calls the shell.
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('示例甲');
    expect(to).not.toHaveBeenCalled();
  });

  it.each(['Escape', '取消', '关闭'])('returns focus to the uninstall key after dismissing uninstall with %s', async (dismiss) => {
    const remove = vi.spyOn(bridge.character, 'removePackage');
    await mount();
    await click(screen.getByRole('button', { name: '全部角色' }));
    await click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
    const list = within(await screen.findByRole('region', { name: '角色管理' }));
    const uninstall = list.getByRole('button', { name: '卸载 示例甲' });
    uninstall.focus();
    await click(uninstall);
    const confirm = screen.getByRole('dialog', { name: '卸载 示例甲？' });
    expect(confirm.contains(document.activeElement)).toBe(true);
    if (dismiss === 'Escape') {
      await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    } else {
      await click(within(confirm).getByRole('button', { name: dismiss }));
    }
    expect(screen.queryByRole('dialog', { name: '卸载 示例甲？' })).toBeNull();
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

  it('reads the roster again once when an uninstall finds the catalog changed, says so, and uninstalls nothing more', async () => {
    const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request) =>
      typeof request === 'string' ? { ok: false, reason: 'catalog_changed' } : { ok: true, cleanups: [] });
    const list = vi.spyOn(bridge.character, 'list');
    render(<ToastHost />);
    await mount('&pane=manage');
    const manage = within(await screen.findByRole('region', { name: '角色管理' }));
    await act(async () => {});
    const reads = list.mock.calls.length;
    await click(manage.getByRole('button', { name: '卸载 示例甲' }));
    await click(within(screen.getByRole('dialog', { name: '卸载 示例甲？' })).getByRole('button', { name: '卸载' }));
    expect(await screen.findByText('角色目录有变化，已重新读取。请再确认一次卸载。')).toBeTruthy();
    await waitFor(() => expect(list.mock.calls.length).toBe(reads + 1));
    await act(async () => {});
    expect(list.mock.calls.length).toBe(reads + 1);
    expect(remove.mock.calls.filter(([request]) => typeof request === 'string')).toEqual([['voice_a', false]]);
  });

  it('has no 更多 key in the page header', async () => {
    await mount();
    await screen.findByRole('group', { name: '角色头像' });
    expect(document.querySelector('[data-page="character"] [data-icon="more"]')).toBeNull();
  });

  it('writes each rail item into the URL', async () => {
    const router = await mount();
    const steps: Array<[string, Record<string, string>]> = [
      ['外观', { pane: 'look' }],
      ['动作', { pane: 'motion' }],
      ['声线', { pane: 'voice' }],
      ['总览', {}],
    ];
    for (const [name, want] of steps) {
      await click(rail(name));
      await waitFor(() => expect(params(router)).toEqual(want));
      expect(rail(name).getAttribute('aria-current')).toBe('page');
    }
  });

  it('on the 导入 page opened from 动作, the lit 动作 cell goes back to 动作表', async () => {
    const router = await mount('&pane=import');
    expect(rail('动作').getAttribute('aria-current')).toBe('page');
    await click(rail('动作'));
    await waitFor(() => expect(params(router)).toEqual({ pane: 'motion' }));
  });

  it('moves the stage beside the panel on a detail page', async () => {
    const router = await mount('&pane=motion');
    const op = document.querySelector('[data-view="operator"]') as HTMLElement;
    expect(op.getAttribute('data-mode')).toBe('detail');
    const bar = screen.getByRole('tablist', { name: '角色页签' });
    expect(document.querySelector('[data-stage]')?.getAttribute('data-mode')).toBe('detail');
    await click(within(bar).getByRole('tab', { name: /表情/ }));
    await waitFor(() => expect(params(router)).toEqual({ pane: 'motion' }));
  });
});
