// 功能 › 语音 › 细项: 语音音量 right under 静音, a percent slider whose save writes voice_volume.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { searchSettings } from '../../src/pages/settings/registry';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

async function mount() {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&view=list&item=voice_volume'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement;

describe('功能 › 语音 › 语音音量', () => {
  it('sits right under 静音 with its one line, a 0–100% slider at 100%', async () => {
    await mount();
    const slider = (await screen.findByRole('slider', { name: '语音音量' })) as HTMLInputElement;
    const rows = [...screen.getByRole('complementary', { name: '语音' }).querySelectorAll('[data-row]')].map((r) => r.getAttribute('data-row'));
    expect(rows.slice(rows.indexOf('mute'), rows.indexOf('mute') + 2)).toEqual(['mute', 'voice_volume']);
    expect(row('voice_volume').textContent).toContain('统一调节所有角色的语音播报音量');
    expect([slider.min, slider.max, slider.getAttribute('aria-valuenow')]).toEqual(['0', '100', '100']);
  });

  it('saves the volume as a fraction under voice_volume', async () => {
    await mount();
    await screen.findByRole('slider', { name: '语音音量' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await act(async () => fireEvent.change(within(row('voice_volume')).getByRole('slider', { name: '语音音量' }), { target: { value: '45' } }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ voice_volume: 0.45 }));
  });

  it('is found by search', () => {
    expect(searchSettings('音量').map((r) => r.id)).toContain('voice_volume');
  });
});
