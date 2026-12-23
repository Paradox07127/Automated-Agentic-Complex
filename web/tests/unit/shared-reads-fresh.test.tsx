import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { followSettings } from '../../src/data/accessReset';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { FACTS_KEY } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { SAVED_QUERY, useSavedSettings } from '../../src/data/settings';
import { DIAG_STATE } from '../../src/mock/diag';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('a privacy change drops what the pages had read of her records', () => {
  const client = createQueryClient();
  let push: (c: { ids: string[] }) => void = () => {};
  followSettings(client, (cb) => ((push = cb), () => {}));
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE);
  client.setQueryData(FACTS_KEY, { facts: ['已删的事实'] });
  push({ ids: ['shot'] });
  expect(client.getQueryData(DIAG_STATE_KEY)).toBeUndefined();
  expect(client.getQueryData(FACTS_KEY)).toBeUndefined();
});

it('a switch turned on in 功能 shows at once wherever the saved values are read', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  pluginsOn('light_ai');
  await pluginsSaved();
  function Other() {
    return <output>{String(useSavedSettings().data?.['plugins.screen_reading'])}</output>;
  }
  const router = createRouter({ routeTree: createRootRoute({ component: () => <><FeaturesPage /><Other /></> }), history: createMemoryHistory({ initialEntries: ['/?still=1&item=plugins.screen_reading'] }) });
  render(<QueryClientProvider client={createQueryClient()}><RouterProvider router={router} /></QueryClientProvider>);
  const other = await waitFor(() => screen.getByText('false', { selector: 'output' }));
  const panel = await screen.findByRole('complementary');
  await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: /^开启/ })));
  await waitFor(() => expect(other.textContent).toBe('true'));
});

it('a setting changed from a menu is read again', async () => {
  const client = createQueryClient();
  const read = vi.spyOn(getBridge().settings, 'read');
  let push: (c: { ids: string[] }) => void = () => {};
  followSettings(client, (cb) => ((push = cb), () => {}));
  new QueryObserver(client, SAVED_QUERY).subscribe(() => {});
  await waitFor(() => expect(client.getQueryData(SAVED_QUERY.queryKey)).toBeDefined());
  read.mockResolvedValue({ saved: { 'beh.stay': true }, statuses: {} });
  push({ ids: ['beh.stay'] });
  await waitFor(() => expect(client.getQueryData(SAVED_QUERY.queryKey)).toMatchObject({ saved: { 'beh.stay': true } }));
});
