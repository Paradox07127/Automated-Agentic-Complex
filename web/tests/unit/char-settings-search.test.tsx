// Settings search over the 行为 and 画面 rows: a result lands on its own group and row; developer-only rows stay out of a normal search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setDevMode } from '../../src/shell/devMode';

const client = () => createQueryClient();

function mount() {
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&group=about'] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function search(q: string) {
  mount();
  fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: q } });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

it('a row of a plug-in\'s card opens 功能 at that row', async () => {
  await search('屏幕感知');
  fireEvent.click((await screen.findAllByRole('button', { name: /屏幕感知/ }))[0]!);
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.screen_awareness/));
});

describe('settings search · 行为 and 画面 rows', () => {
  it('opens 自定义 at a row a search lands in it', async () => {
    setDevMode(false);
    await search('贴图分辨率');
    fireEvent.click(await screen.findByRole('button', { name: /贴图分辨率/ }));
    await waitFor(() => expect(document.querySelector('[data-row="rnd.texLimit"]')?.className).toMatch(/hl/));
  });
});
