import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { createQueryClient } from '../../src/data/queryClient';
import { pluginsBody, STAGED_PLUGIN, USER_PLUGIN } from '../../src/mock/plugins';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search = '') {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const node = (id: string) => document.querySelector<HTMLElement>(`[data-node="${id}"]`);

describe('功能 canvas from GET /plugins', () => {
  afterEach(() => {
    cleanup();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  describe('with the table as agentd answers it', () => {
    beforeEach(() => {
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
      pluginsOn('light_ai', 'screen_reading');
    });

    it('puts a user plug-in into 自定义插件 under the 插件 badge, with its own name and line', async () => {
      await mount();
      await waitFor(() => expect(node(USER_PLUGIN.id)).not.toBeNull());
      expect(node(USER_PLUGIN.id)!.textContent).toContain('截图翻译');
      expect(node(USER_PLUGIN.id)!.textContent).toContain('插件');
      expect(document.querySelector('[data-group="custom"]')?.textContent).toContain('自定义插件');
    });

    it('opens a user plug-in\'s details from a link to it, as the palette\'s 功能 row sends', async () => {
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(panel.textContent).toContain('本地文件'));
    });

    it('shows where it is from and what agentd worked out from its inputs, and removes it after the confirm', async () => {
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      await waitFor(() => expect(node(USER_PLUGIN.id)).not.toBeNull());
      await act(async () => void fireEvent.click(node(USER_PLUGIN.id)!));
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(panel.textContent).toContain('本地文件'));
      expect(panel.textContent).toContain('按它用到的输入算出');
      await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: '移除插件…' })));
      const ask = await screen.findByRole('dialog', { name: /移除「截图翻译」/ });
      expect(ask.textContent).toContain('会删掉它的设置和存的密钥');
      await act(async () => void fireEvent.click(within(ask).getByRole('button', { name: '移除' })));
      await waitFor(() => expect(node(USER_PLUGIN.id)).toBeNull());
    });

    it('names a user plug-in by its own name among the features 屏幕识读 drives and stops', async () => {
      await mount('&item=screen_reading');
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(within(panel).getByRole('button', { name: '截图翻译' })).toBeTruthy());
      expect(panel.textContent).not.toContain(USER_PLUGIN.id);
    });

    it('imports a package: the confirm window lists what it needs, and 安装并开启 puts it on the canvas', async () => {
      await mount();
      await waitFor(() => expect(node(USER_PLUGIN.id)).not.toBeNull());
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: '导入插件…' })));
      const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
      expect(pop.textContent).toContain('本地文件 · bob · 0.2.0');
      expect(pop.textContent).toContain('屏幕识读 ✓');
      await act(async () => void fireEvent.click(within(pop).getByRole('button', { name: '安装并开启' })));
      await waitFor(() => expect(node('bob.polite-rewrite')).not.toBeNull());
    });

    it('shows 外部内核接入, custom user plug-ins and 导入插件… in list view too', async () => {
      await mount('&view=list');
      await waitFor(() => expect(document.querySelector(`[data-plugin="${USER_PLUGIN.id}"]`)?.textContent).toContain('截图翻译'));
      const bridge = document.querySelector<HTMLElement>('[data-row="plugins.harness_bridge"]')!;
      expect(within(bridge).getByRole('button', { name: '前往 AI 引擎选择' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '导入插件…' })).toBeTruthy();
    });
  });

  it('draws a user plug-in\'s own icon on its node and in its details, the magnifier for one without', async () => {
    const icon = 'data:image/png;base64,iVBORw0KGgo=';
    const own: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true }, null, false, [{ ...USER_PLUGIN, icon }, { ...STAGED_PLUGIN, icon: null, on: false, state: 'off' }]) }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [own] });
    pluginsOn('light_ai');
    await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
    await waitFor(() => expect(node(USER_PLUGIN.id)).not.toBeNull());
    const image = (root: Element) => root.querySelector<HTMLElement>('[data-stub="FeatureIcon"] > span')!;
    expect(image(node(USER_PLUGIN.id)!).style.getPropertyValue('--fi-img')).toBe(`url("${icon}")`);
    await act(async () => void fireEvent.click(node(USER_PLUGIN.id)!));
    expect(image(await screen.findByRole('complementary')).style.getPropertyValue('--fi-img')).toBe(`url("${icon}")`);
    expect(image(node(STAGED_PLUGIN.id)!).style.getPropertyValue('--fi-img')).toContain('icon_magnifier');
  });

  it('takes a built-in\'s section from the table, not from a list of its own', async () => {
    // agentd moving 打牌 into 屏幕感知 moves its node there.
    const moved: MockRoute = { method: 'GET', path: '/plugins', handler: () => {
      const body = pluginsBody({ light_ai: true }, null, false, [USER_PLUGIN]);
      return { status: 200, body: { ...body, plugins: body.plugins.map((p) => (p.id === 'card_game' ? { ...p, section: 'screen' } : p)) } };
    } };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [moved] });
    pluginsOn('light_ai');
    await mount();
    await waitFor(() => expect(document.querySelector('[data-group="screen"]')?.textContent).toContain('/5'));
    expect(document.querySelector('[data-group="create"]')?.textContent).toContain('/3');
  });
});
