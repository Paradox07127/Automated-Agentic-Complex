// 角色页总览：默认（无参数、`?pane=overview`）是总览；左侧头像条点头像直接请求换人；最右竖栏写 URL 参数；舞台元素仍带 data-preview-stage。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
    expect(document.querySelector('[data-stage]')?.textContent).toContain('祀');
  });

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

  it.each(['Escape', '取消', '关闭'])('returns focus to the uninstall key after dismissing uninstall with %s', async (dismiss) => {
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

  it('shows the roster read failure, not the reread notice, when the read after catalog_changed fails', async () => {
    const { manage, settle, removals } = await changedOnUninstall();
    const before = toasts(CHANGED);
    await click(manage.getByRole('button', { name: '卸载 佩丽卡' }));
    await click(within(screen.getByRole('alertdialog', { name: '卸载 佩丽卡？' })).getByRole('button', { name: '卸载' }));
    await act(async () => settle().fail({ code: 'failed', detail: 'catalog gone' }));
    expect(await screen.findByText('读取角色列表失败：角色目录不可用，以下为上次缓存的数据')).toBeTruthy();
    expect(toasts(CHANGED)).toBeLessThanOrEqual(before);
    expect(locked(manage.getByRole('button', { name: '卸载 陈千语' }))).toBe(false);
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
      ['语音', { pane: 'voice' }],
      ['设定', { pane: 'persona' }],
      ['总览', {}],
    ];
    for (const [name, want] of steps) {
      await click(rail(name));
      await waitFor(() => expect(params(router)).toEqual(want));
      expect(rail(name).getAttribute('aria-current')).toBe('page');
    }
  });

  it('lights 设定 in the rail on ?pane=persona', async () => {
    await mount('&pane=persona');
    expect(rail('设定').getAttribute('aria-current')).toBe('page');
    expect(rail('总览').getAttribute('aria-current')).toBeNull();
  });

  it('opens 设定 with a field being typed (`edit`) and a field’s ··· menu (`more`) from the address, both at once', async () => {
    await mount('&pane=persona&edit=personality&more=user_title');
    const box = await screen.findByRole('textbox', { name: '性格' });
    expect((box as HTMLTextAreaElement).value).toBe('温和、认真，对没见过的东西很好奇');
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '恢复角色包原文' })).toBeTruthy();
    expect(menu.closest('[data-row]')?.getAttribute('data-row')).toBe('persona.user_title');
    // The menu holds the focus; the field stays open until it is left.
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'));
    expect(screen.getByRole('textbox', { name: '性格' })).toBeTruthy();
  });

  it('marks only the head on the desktop with the formation mark, and its + slot imports a character package', async () => {
    const check = vi.spyOn(bridge.character, 'importPackage');
    await mount();
    const heads = screen.getByRole('group', { name: '角色头像' });
    expect(within(heads).getByRole('button', { name: '祀' }).querySelector('[data-mark="in-use"]')).not.toBeNull();
    expect(within(heads).getByRole('button', { name: '佩丽卡' }).querySelector('[data-mark="in-use"]')).toBeNull();
    await click(within(heads).getByRole('button', { name: '导入角色包…' }));
    expect(check).toHaveBeenCalledWith({ step: 'check', folder: false });
  });

  it("offers switch, export and uninstall in a head's right-click menu", async () => {
    const out = vi.spyOn(bridge.character, 'exportPackage');
    await mount();
    const heads = screen.getByRole('group', { name: '角色头像' });
    await act(async () => void fireEvent.contextMenu(within(heads).getByRole('button', { name: '佩丽卡' }), { clientX: 400, clientY: 20 }));
    const menu = await screen.findByRole('menu', { name: '佩丽卡' });
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['切换到 佩丽卡', '导出', '卸载…']);
    await click(within(menu).getByRole('menuitem', { name: '导出' }));
    expect(out).toHaveBeenCalledWith('voice_a');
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
