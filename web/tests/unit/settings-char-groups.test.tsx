import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

let bridge: AgenticComplexBridge;

function mount(component: RouteComponent, search: string) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

beforeEach(() => {
  localStorage.clear();
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  localStorage.clear();
});

describe('settings 行为 and 画面', () => {
  it('undoes a change from its toast, as the footer says', async () => {
    const before = (await bridge.settings.read()).saved['beh.sit'];
    render(<ToastHost />);
    mount(SettingsPage, '&group=behavior');
    const control = await waitFor(() => within(document.getElementById('set-beh.sit')!).getByRole('switch'));
    fireEvent.click(control);
    await waitFor(async () => expect((await bridge.settings.read()).saved['beh.sit']).not.toEqual(before));
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(async () => expect((await bridge.settings.read()).saved['beh.sit']).toEqual(before));
  });
});
