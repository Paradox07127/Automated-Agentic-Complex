import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { Layout } from '../../src/shell/Layout';
import { stubMatchMedia } from './mediaStub';
import { WithQuery } from './withQuery';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

it('a page opened by a key press is named in its heading, which takes the focus, and in the window title', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/home', component: () => <button type="button" onClick={() => void router.navigate({ to: '/memory' })}>open</button> }),
      createRoute({ getParentRoute: () => root, path: '/memory', component: () => <p>memory</p> }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/home'] }),
  });
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  const key = await screen.findByRole('button', { name: 'open' });
  key.focus();
  fireEvent.click(key);
  await screen.findByText('memory');
  const title = screen.getByRole('heading', { level: 1, name: '记忆' });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(document.title).toBe('记忆 — Agentic Complex');
});
