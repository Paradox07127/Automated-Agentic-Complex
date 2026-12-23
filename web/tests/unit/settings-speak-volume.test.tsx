import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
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
  it('saves the volume as a fraction under voice_volume', async () => {
    await mount();
    await screen.findByRole('slider', { name: '语音音量' });
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await act(async () => fireEvent.change(within(row('voice_volume')).getByRole('slider', { name: '语音音量' }), { target: { value: '45' } }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ voice_volume: 0.45 }));
  });
});

it('a chosen sound output that is unplugged stays chosen and says so, until it is back', async () => {
  const media = new EventTarget();
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: Object.assign(media, { enumerateDevices: async () => [] }) }));
  const speaker = { id: 'mac', name: 'MacBook Pro 扬声器', isDefault: true }, pods = { id: 'pods', name: 'AirPods Pro', isDefault: false };
  const { settings } = window.agenticComplex!;
  let there = [speaker, pods];
  vi.spyOn(settings, 'speakers').mockImplementation(async () => there);
  const save = vi.spyOn(settings, 'save');
  await mount();
  const pick = await screen.findByRole('button', { name: /声音输出设备/ });
  await act(async () => fireEvent.click(pick));
  await act(async () => fireEvent.click(screen.getByRole('option', { name: 'AirPods Pro' })));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ soundOutput: 'pods' }));
  there = [speaker];
  await act(async () => void media.dispatchEvent(new Event('devicechange')));
  expect(pick.textContent).toContain('AirPods Pro（未连接，使用系统默认）');
  there = [speaker, pods];
  await act(async () => void media.dispatchEvent(new Event('devicechange')));
  expect(pick.textContent).toBe('AirPods Pro');
  vi.unstubAllGlobals();
});
