// 角色页「动作」: one 动作库 and one 开关 in either mode, each listing the motions she has; outside 开发者模式 a switch saves as it
// flips, 开发者模式 keeps 编排 with its weights and the commit bar's 保存.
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
const switchRow = (id: string) => document.querySelector<HTMLElement>(`[data-motion-switch="${id}"]`);
const openSwitches = async () => {
  await click(within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name: /开关/ }));
  return within(panel()).findByRole('region', { name: '动作开关' });
};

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

  it('has no 编排 tab and no weights; 动作库 lists only the motions she has, with 桌面预览 and no 保存', async () => {
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    expect(tabs()).toEqual(['motion', 'switches', 'expression', 'generate']);
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.getByRole('group', { name: '桌面预览' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(motionRow('think')).toBeNull();
    const nod = motionRow('nod')!;
    expect(within(nod).getByRole('button', { name: /点头附和/ })).toBeTruthy();
    expect(within(nod).queryByRole('switch')).toBeNull();
  });

  it('开关 lists each motion she has by its name and 开 / 关, 必需 where it cannot be off', async () => {
    await mount();
    await openSwitches();
    expect(switchRow('think')).toBeNull();
    expect(within(switchRow('nod')!).getByRole('switch', { name: '点头附和' })).toBeTruthy();
    expect(within(switchRow('talk')!).queryByRole('switch')).toBeNull();
    expect(switchRow('talk')!.textContent).toContain('必需');
    // When it plays is the foot line's, for the row pointed at.
    const foot = () => document.querySelector('[data-motion-switches] [data-stub="SRowFoot"]')!.textContent;
    expect(foot()).toBe('');
    fireEvent.mouseEnter(switchRow('nod')!);
    expect(foot()).toBe('点头附和批准之后');
    fireEvent.mouseLeave(switchRow('nod')!);
    expect(foot()).toBe('');
  });

  it('a section chip jumps to that section', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    await mount();
    const pane = await openSwitches();
    const chips = within(pane).getByRole('group', { name: '跳转到分区' });
    const pressed = () => within(chips).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
    expect(pressed()).toEqual(['对话']);
    await click(within(chips).getByRole('button', { name: '互动' }));
    expect(pressed()).toEqual(['互动']);
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(pane.querySelector('[data-group="touch"]'));
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('opens 动作库 for ?pane=chain', async () => {
    await mount('&pane=chain');
    expect(await within(panel()).findByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '编排' })).toBeNull();
  });

  it('saves a switch as it flips', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    await mount();
    await openSwitches();
    const sw = within(switchRow('nod')!).getByRole('switch', { name: '点头附和' });
    await click(sw);
    expect(set).toHaveBeenCalledWith(expect.any(String), { nod: false });
    await waitFor(() => expect(within(switchRow('nod')!).getByRole('switch', { name: '点头附和' }).getAttribute('aria-checked')).toBe('false'));
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  });
});

describe('动作 in 开发者模式', () => {
  beforeEach(() => setDevMode(true));

  it('keeps 编排 with its weights and the commit bar', async () => {
    await mount();
    await within(panel()).findByRole('grid', { name: '全部动作' });
    expect(tabs()).toEqual(['motion', 'switches', 'expression', 'generate', 'chain']);
    expect(screen.getByRole('group', { name: '桌面预览' })).toBeTruthy();
    expect(motionRow('think')).toBeNull();
    await click(within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name: /编排/ }));
    await screen.findByRole('radiogroup', { name: '池子类型' });
    expect((await screen.findAllByRole('spinbutton')).length).toBeGreaterThan(0);
    expect(screen.getByRole('group', { name: '保存动作设置' })).toBeTruthy();
  });

  it('keeps a switch as a draft until 保存', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    await mount();
    await openSwitches();
    await click(within(switchRow('nod')!).getByRole('switch', { name: '点头附和' }));
    expect(set).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: '保存' }));
    expect(set).toHaveBeenCalledWith(expect.any(String), { nod: false });
  });
});
