// 功能 › 语音 › 麦克风: the input 按住说话 records, 跟随系统 first; a saved input that is gone says so; no grant, no pick.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { searchSettings } from '../../src/pages/settings/registry';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

const HEADSET = 'AppleUSBAudioEngine:Generic:USB Headset:1100000:2';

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
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&view=list&item=micDevice'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const row = await waitFor(() => {
    const r = document.querySelector('[data-row="micDevice"]') as HTMLElement | null;
    expect(r).not.toBeNull();
    return r!;
  });
  return { row, trigger: within(row).getByRole('button', { name: '麦克风' }) };
}

describe('功能 › 语音 › 麦克风', () => {
  it('follows the system by default, naming its microphone, with every input listed after it', async () => {
    const { row, trigger } = await mount();
    await waitFor(() => expect(trigger.textContent).toBe('跟随系统（MacBook Pro 麦克风）'));
    expect(row.textContent).toContain('选择语音输入时使用的麦克风设备');
    await act(async () => fireEvent.click(trigger));
    const options = within(screen.getByRole('listbox', { name: '麦克风' })).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['跟随系统（MacBook Pro 麦克风）', 'MacBook Pro 麦克风', 'USB 耳机', 'AirPods Pro']);
  });

  it('saves the picked input by its id and shows its name', async () => {
    const { trigger } = await mount();
    await waitFor(() => expect(trigger.textContent).toContain('跟随系统'));
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await act(async () => fireEvent.click(trigger));
    await act(async () => fireEvent.click(screen.getByRole('option', { name: 'USB 耳机' })));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ micDevice: HEADSET }));
    expect(trigger.textContent).toBe('USB 耳机');
  });

  it('a saved input that is not connected reads as such, the system\'s used meanwhile', async () => {
    await window.agenticComplex!.settings.save({ micDevice: 'Yeti-Stereo-Microphone' });
    const { trigger } = await mount();
    await waitFor(() => expect(trigger.textContent).toBe('Yeti-Stereo-Microphone（未连接，使用系统默认）'));
  });

  it('reads the inputs again as the list opens', async () => {
    const list = vi.spyOn(window.agenticComplex!.settings, 'microphones');
    const { trigger } = await mount();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    list.mockResolvedValueOnce([{ id: 'Studio', name: 'Studio Mic', isDefault: true }]);
    await act(async () => fireEvent.focus(trigger));
    await waitFor(() => expect(trigger.textContent).toBe('跟随系统（Studio Mic）'));
  });

  it('without the microphone grant the pick is off, saying why and leading to the grant', async () => {
    vi.spyOn(window.agenticComplex!.permissions, 'status').mockResolvedValue({ microphone: 'denied' });
    const { row, trigger } = await mount();
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(true));
    const go = within(row).getByRole('button', { name: '未授予麦克风权限，请先前往开启' });
    await act(async () => fireEvent.click(go));
    expect(window.location.hash).toBe('#/settings?group=privacy&item=microphone&focus=set-microphone');
  });

  it('without the microphone grant the way to the grant stays on screen and in the tab order, on the page whose descriptions go to the foot line', async () => {
    vi.spyOn(window.agenticComplex!.permissions, 'status').mockResolvedValue({ microphone: 'denied' });
    const { row } = await mount();
    const go = await waitFor(() => within(row).getByRole('button', { name: '未授予麦克风权限，请先前往开启' }));
    expect(row.hasAttribute('data-foot')).toBe(true);
    // The foot scope hides the row's own description; its copy in the foot line is aria-hidden.
    const desc = row.getAttribute('aria-describedby');
    expect(desc !== null && document.getElementById(desc)?.contains(go)).toBeFalsy();
    act(() => go.focus());
    expect(document.activeElement).toBe(go);
  });

  it('is found by search'
, () => {
    expect(searchSettings('麦克风').map((r) => r.id)).toContain('micDevice');
  });
});
