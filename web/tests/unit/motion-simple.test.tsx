// 角色页「动作」outside 开发者模式: 动作表, 表情, 生成 and 导入, each present motion's name, ▶ and switch, a switch saved as it flips;
// 开发者模式 keeps 编排 with its weights and the commit bar.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setDevMode } from '../../src/shell/devMode';
import { setNavRouter } from '../../src/shell/nav';

let bridge: AgenticComplexBridge;

async function mount(search = '&pane=motion') {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('tablist', { name: '角色页签' });
  await screen.findByRole('tabpanel');
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const tabs = () => within(screen.getByRole('tablist', { name: '角色页签' })).getAllByRole('tab').map((t) => t.getAttribute('data-tab'));
const panel = () => screen.getByRole('tabpanel');
const motionRow = (id: string) => document.querySelector<HTMLElement>(`[data-motion="${id}"]`);

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  localStorage.removeItem('ef.devMode');
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作 outside 开发者模式', () => {
  beforeEach(() => setDevMode(false));

  it('has no 编排 tab, no weights and no commit bar, and lists only the motions she has', async () => {
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    expect(tabs()).toEqual(['motion', 'expression', 'generate', 'mocap', 'import']);
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('group', { name: '桌面预览' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('textbox', { name: '搜索动作' })).toBeNull();
    expect(motionRow('think')).toBeNull();
    const nod = motionRow('nod')!;
    expect(nod.textContent).toBe('点头附和');
    expect(within(nod).getByRole('button', { name: /点头附和/ })).toBeTruthy();
    expect(within(nod).getByRole('switch', { name: '点头附和' })).toBeTruthy();
  });

  it('opens 动作表 for ?pane=chain', async () => {
    await mount('&pane=chain');
    expect(await within(panel()).findByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '编排' })).toBeNull();
  });

  it('saves a switch as it flips', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    const sw = within(motionRow('nod')!).getByRole('switch', { name: '点头附和' });
    await click(sw);
    expect(set).toHaveBeenCalledWith(expect.any(String), { nod: false });
    await waitFor(() => expect(within(motionRow('nod')!).getByRole('switch', { name: '点头附和' }).getAttribute('aria-checked')).toBe('false'));
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  });
});

describe('动作 in 开发者模式', () => {
  beforeEach(() => setDevMode(true));

  it('keeps 编排 with its weights and the commit bar', async () => {
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    expect(tabs()).toEqual(['motion', 'chain', 'expression', 'generate', 'mocap', 'import']);
    expect(screen.getByRole('group', { name: '桌面预览' })).toBeTruthy();
    expect(motionRow('think')).toBeTruthy();
    await click(within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name: /编排/ }));
    await screen.findByRole('radiogroup', { name: '池子类型' });
    expect((await screen.findAllByRole('spinbutton')).length).toBeGreaterThan(0);
    expect(screen.getByRole('group', { name: '保存动作设置' })).toBeTruthy();
  });

  it('keeps a switch as a draft until 保存', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    await click(within(motionRow('nod')!).getByRole('switch', { name: '点头附和' }));
    expect(set).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: '保存' }));
    expect(set).toHaveBeenCalledWith(expect.any(String), { nod: false });
  });
});
