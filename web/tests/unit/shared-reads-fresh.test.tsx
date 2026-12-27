import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { followSettings } from '../../src/data/accessReset';
import { createQueryClient } from '../../src/data/queryClient';
import { SAVED_QUERY, useSavedSettings } from '../../src/data/settings';
import { FeaturesPage } from '../../src/pages/features/Page';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('a switch turned on in 功能 shows at once wherever the saved values are read', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  pluginsOn('light_ai');
  await pluginsSaved();
  function Other() {
    return <output>{String(useSavedSettings().data?.['plugins.screen_reading'])}</output>;
  }
  mountPage(() => <><FeaturesPage /><Other /></>, '/?still=1&item=plugins.screen_reading');
  const other = await waitFor(() => screen.getByText('false', { selector: 'output' }));
  const panel = await screen.findByRole('complementary');
  await act(async () => void fireEvent.click(await within(panel).findByRole('switch', { name: '屏幕识读' })));
  await waitFor(() => expect(other.textContent).toBe('true'));
});

it('a menu choice survives a pending read of the earlier settings', async () => {
  const client = createQueryClient();
  vi.spyOn(getBridge().settings, 'read')
    .mockResolvedValueOnce({ saved: { 'beh.stay': false }, statuses: {} })
    .mockResolvedValue({ saved: { 'beh.stay': true }, statuses: {} });
  let push: (c: { ids: string[] }) => void = () => {};
  followSettings(client, (cb) => ((push = cb), () => {}));
  const saved = new QueryObserver(client, SAVED_QUERY);
  const stop = saved.subscribe(() => {});
  push({ ids: ['beh.stay'] });
  await waitFor(() => expect(saved.getCurrentResult().isSuccess).toBe(true));
  expect(saved.getCurrentResult().data?.saved['beh.stay']).toBe(true);
  stop();
});
