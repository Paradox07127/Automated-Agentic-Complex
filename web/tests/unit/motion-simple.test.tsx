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
const panel = () => screen.getByRole('tabpanel');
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
