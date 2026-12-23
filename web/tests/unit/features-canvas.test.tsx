import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginKey } from '../../src/shell/plugins';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';

async function mount(search: string) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('功能 canvas', () => {
  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });
  afterEach(() => {
    cleanup();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  it('lets 附带截图 be set from 电脑操作 while 屏幕识读 is off', async () => {
    pluginsOn('light_ai', 'computer_use');
    await mount('&item=plugins.computer_use');
    const panel = await screen.findByRole('complementary');
    const toggle = await within(panel).findByRole('switch', { name: '附带截图' });
    expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
    expect((await window.agenticComplex!.settings.read()).saved.shot).toBe(true);
    await act(async () => void fireEvent.click(toggle));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '关闭并删除' })));
    expect((await window.agenticComplex!.settings.read()).saved.shot).toBe(false);
  });

  it('keeps a moved block where it was put after the page is left, until 整理', async () => {
    const at = () => document.querySelector<HTMLElement>('[data-node="voice"]')!.style.cssText;
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    const home = at();
    fireEvent.keyDown(document.querySelector('[data-node="voice"]')!, { key: 'ArrowRight' });
    const moved = at();
    expect(moved).not.toBe(home);
    cleanup();
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    expect(at()).toBe(moved);
    fireEvent.click(screen.getByRole('button', { name: '整理' }));
    expect(at()).toBe(home);
    cleanup();
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    expect(at()).toBe(home);
  });

  it('says which macOS voice input needs on the rows for it where the system cannot take it, and leaves her own voice', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, capabilities: { voiceInput: false } });
    pluginsOn('voice');
    await mount('&item=plugins.voice');
    const panel = await screen.findByRole('complementary');
    await within(panel).findAllByText('语音输入需要 macOS 26 或更新');
    const told = Array.from(panel.querySelectorAll('[data-row]')).filter((r) => r.textContent?.includes('macOS 26')).map((r) => r.getAttribute('data-row'));
    expect(told).toEqual(['micDevice', 'hk_ptt', 'hk_talk']);
  });

  it('turns a locked feature on together with its prerequisite', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), false])));
    await mount('&item=plugins.external_access');
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: /^连同.*AI 对话.*一起开启/ })));
    const saved = (await window.agenticComplex!.settings.read()).saved;
    expect([saved[pluginKey('light_ai')], saved[pluginKey('external_access')]]).toEqual([true, true]);
  });
});
