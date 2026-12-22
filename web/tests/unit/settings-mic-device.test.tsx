// 功能 › 语音 › 麦克风: the input 按住说话 records, 跟随系统 first; a saved input that is gone says so; no grant, no pick.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { isDisabled } from './dom';

const HEADSET = 'AppleUSBAudioEngine:Generic:USB Headset:1100000:2';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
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

  it('a list that cannot be read says so on the row, and a later read that works clears it', async () => {
    const list = window.agenticComplex!.settings.microphones;
    const read = vi.spyOn(window.agenticComplex!.settings, 'microphones').mockRejectedValue(new Error('ipc closed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { row, trigger } = await mount();
    await waitFor(() => expect(row.textContent).toContain('没能读取麦克风列表，下拉里只有跟随系统。请确认麦克风已连接，再打开此列表重试'));
    expect(row.textContent).not.toContain('ipc closed');
    read.mockImplementation(list);
    await act(async () => fireEvent.focus(trigger));
    await waitFor(() => expect(row.textContent).not.toContain('没能读取麦克风列表'));
  });

  it('a system with no audio input says no microphone was found, and stops saying so once one is plugged in', async () => {
    const devices: Array<{ kind: string }> = [{ kind: 'audiooutput' }, { kind: 'videoinput' }];
    const media = Object.assign(new EventTarget(), { enumerateDevices: async () => devices });
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: media }));
    const { row } = await mount();
    await waitFor(() => expect(row.textContent).toContain('没有找到麦克风，按住说话无法录音。请接上麦克风，接好后这里会自动更新'));
    devices.push({ kind: 'audioinput' });
    await act(async () => void media.dispatchEvent(new Event('devicechange')));
    await waitFor(() => expect(row.textContent).not.toContain('没有找到麦克风'));
  });

  it('without the microphone grant the pick is off, saying why and leading to the grant', async () => {
    vi.spyOn(window.agenticComplex!.permissions, 'status').mockResolvedValue({ microphone: 'denied' });
    const { row, trigger } = await mount();
    await waitFor(() => expect(isDisabled(trigger)).toBe(true));
    const go = within(row).getByRole('button', { name: '未授予麦克风权限，请先前往开启' });
    await act(async () => fireEvent.click(go));
    expect(window.location.hash).toBe('#/settings?group=privacy&item=microphone&focus=set-microphone');
  });
});
