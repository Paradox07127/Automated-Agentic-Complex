import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { createQueryClient } from '../../src/data/queryClient';
import { pluginsBody, STAGED_PLUGIN, USER_PLUGIN } from '../../src/mock/plugins';
import { FeaturesPage } from '../../src/pages/features/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search = '') {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
      <ToastHost />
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
  });

  it('shows what an update replaces and adds, and a permission not granted as such, before installing', async () => {
    window.location.hash = '#/?perms=denied:screenRecording';
    const update = { ...STAGED_PLUGIN, permissions: ['screenRecording'], outbound: ['kernel', 'wintext', 'shot'], replaces: { version: '0.1.0', added: { requires: [], outbound: ['shot'], permissions: ['screenRecording'] } } };
    const stage: MockRoute = { method: 'POST', path: '/plugins/install', handler: () => ({ status: 200, body: { token: '1'.repeat(32), preview: update } }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [stage] });
    pluginsOn('light_ai', 'screen_reading');
    await mount();
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
    const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
    expect(pop.textContent).toContain('已装的 0.1.0，它的设置保留');
    expect(pop.textContent).toContain('这一版新增：屏幕录制、你按下时那一屏的截图');
    expect(pop.textContent).toContain('屏幕录制 · 未授权');
  });

  describe('a user plug-in\'s own rows and state in its details', () => {
    const TEXT = { key: 'prefix', kind: 'text', title: { 'zh-Hans': '前缀', en: 'Prefix', ja: '接頭辞' }, description: null, default: '', value: 'old' } as const;
    // The table read after a save, or the refusal, must not overwrite what was typed while the save ran.
    it.each(['taken', 'refused'] as const)('keeps text typed while an earlier save ran when that save is %s', async (how) => {
      let saved = 'old';
      let reads: string[] = [];
      let answer: (() => void) | undefined;
      const routes: MockRoute[] = [
        {
          method: 'GET',
          path: '/plugins',
          handler: () => {
            reads.push(saved);
            return { status: 200, body: pluginsBody({ light_ai: true, screen_reading: true }, null, false, [{ ...USER_PLUGIN, settings: [{ ...TEXT, value: saved }] }]) };
          },
        },
        {
          method: 'PUT',
          path: '/plugins/:id',
          handler: ({ body }) =>
            new Promise((r) => void (answer = () => {
              if (how === 'refused') return r({ status: 400, body: { error: 'plugin_invalid_setting', detail: 'prefix' } });
              saved = (body as { settings: { prefix: string } }).settings.prefix;
              r({ status: 200, body: {} });
            })),
        },
      ];
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
      pluginsOn('light_ai', 'screen_reading');
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      const panel = await screen.findByRole('complementary');
      const box = (await within(panel).findByRole('textbox', { name: '前缀' })) as HTMLInputElement;
      fireEvent.change(box, { target: { value: 'A' } });
      await act(async () => void fireEvent.blur(box));
      await waitFor(() => expect(answer).toBeDefined());
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'AB' } });
      reads = [];
      await act(async () => void answer!());
      if (how === 'taken') await waitFor(() => expect(reads).toContain('A'));
      else await screen.findAllByText(/^没存上/);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(box.value).toBe('AB');
    });
  });
});
