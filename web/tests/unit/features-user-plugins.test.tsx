import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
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

    it('puts a user plug-in into 自定义插件 under the 插件 badge, with its own name and line', async () => {
      await mount();
      await waitFor(() => expect(node(USER_PLUGIN.id)).not.toBeNull());
      expect(node(USER_PLUGIN.id)!.textContent).toContain('截图翻译');
      expect(node(USER_PLUGIN.id)!.textContent).toContain('插件');
      expect(document.querySelector('[data-group="custom"]')?.textContent).toContain('自定义插件');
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
      expect(screen.queryByText(i18n.t('settings:featureBoard.customEmpty'))).toBeNull();
    });
  });

  it('shows 自定义插件 in list view with a line on importing while the user has no plug-in of their own', async () => {
    const none: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true }, null, false, []) }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [none] });
    pluginsOn('light_ai');
    await mount('&view=list');
    const custom = await screen.findByRole('region', { name: '自定义插件' });
    expect(within(custom).getByText(i18n.t('settings:featureBoard.customEmpty'))).toBeTruthy();
    expect(screen.getByRole('button', { name: '导入插件…' })).toBeTruthy();
  });

  // The canvas draws no frame without members, so the empty 自定义插件 is not there: 导入插件… itself says what it is for.
  it('says on 导入插件… on the canvas what importing a plug-in does', async () => {
    const none: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true }, null, false, []) }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [none] });
    pluginsOn('light_ai');
    await mount();
    const key = await screen.findByRole('button', { name: '导入插件…' });
    expect(key.getAttribute('title')).toBe(i18n.t('settings:featureBoard.customEmpty'));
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

  // agentd's refusals of POST /plugins/install (plugins/store.py, plugins/manifest.py), each with a sentence of its own.
  it.each([
    ['invalid_package: kind', 'kind'],
    ['invalid_package: archive', 'archive'],
    ['invalid_package: files', 'files'],
    ['invalid_package: bytes', 'bytes'],
    ['invalid_package: link', 'link'],
    ['invalid_manifest: plugin.json', 'manifestFile'],
    ['invalid_manifest: settings.key', 'manifest'],
  ] as const)('says why a package agentd refuses as %s was not imported, in a toast with a close key', async (error, reason) => {
    const stage: MockRoute = { method: 'POST', path: '/plugins/install', handler: () => ({ status: 400, body: { error } }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [stage] });
    pluginsOn('light_ai');
    await mount();
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
    const said = await screen.findByText(i18n.t(`userPlugins:import.reason.${reason}`));
    expect(said.closest('[data-stub="Toast"]')!.getAttribute('data-persistent')).toBe('true');
  });

  it('says the general sentence for a refusal it has no words for, with agentd\'s own in developer mode', async () => {
    const stage: MockRoute = { method: 'POST', path: '/plugins/install', handler: () => ({ status: 400, body: { error: 'invalid_package: something_new' } }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [stage] });
    pluginsOn('light_ai');
    await mount();
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
    const toast = await waitFor(() => {
      const newest = [...document.querySelectorAll<HTMLElement>('[data-stub="Toast"]')].at(-1);
      expect(newest?.textContent).toContain(i18n.t('userPlugins:import.failed', { reason: i18n.t('overview:err.badRequest') }));
      return newest!;
    });
    expect(toast.textContent).toContain('invalid_package: something_new');
    expect(toast.getAttribute('data-persistent')).toBe('true');
  });

  it('keeps 导入插件… busy while agentd checks the package, and the window open with its key busy until the install is done', async () => {
    let checked: (() => void) | undefined;
    let installed: (() => void) | undefined;
    const routes: MockRoute[] = [
      { method: 'POST', path: '/plugins/install', handler: () => new Promise((r) => void (checked = () => r({ status: 200, body: { token: '2'.repeat(32), preview: { ...STAGED_PLUGIN, replaces: null } } }))) },
      { method: 'POST', path: '/plugins/install/:token', handler: () => new Promise((r) => void (installed = () => r({ status: 200, body: { plugin: STAGED_PLUGIN } }))) },
    ];
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
    pluginsOn('light_ai', 'screen_reading');
    await mount();
    const key = await screen.findByRole('button', { name: '导入插件…' });
    await act(async () => void fireEvent.click(key));
    await waitFor(() => expect(checked).toBeDefined());
    expect(key.getAttribute('aria-busy')).toBe('true');
    await act(async () => void checked!());
    const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
    const ok = within(pop).getByRole('button', { name: '安装并开启' });
    await act(async () => void fireEvent.click(ok));
    await waitFor(() => expect(installed).toBeDefined());
    expect(screen.getByRole('dialog', { name: '安装插件「礼貌改写」' })).toBe(pop);
    expect(ok.getAttribute('aria-busy')).toBe('true');
    await act(async () => void installed!());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '安装插件「礼貌改写」' })).toBeNull());
  });

  it('says the plug-in cannot run yet when the prerequisites it turns on were not saved', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('light_ai');
    await mount();
    vi.spyOn(window.agenticComplex.settings, 'save').mockRejectedValue(new Error('down'));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
    const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
    await act(async () => void fireEvent.click(within(pop).getByRole('button', { name: '连同屏幕识读一起安装并开启' })));
    expect(await screen.findByText(i18n.t('userPlugins:install.doneOff', { name: '礼貌改写', names: '屏幕识读' }))).toBeTruthy();
  });

  it('says why a user plug-in is off while agentd could not read the plug-in state, in its card and its details', async () => {
    const said = /^插件状态文件读不出，已全部按关处理/;
    const off: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true }, null, false, [{ ...USER_PLUGIN, on: false, state: 'off', reason: 'state_unreadable' }]) }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [off] });
    pluginsOn('light_ai');
    await mount(`&view=list&item=${encodeURIComponent(USER_PLUGIN.id)}`);
    await waitFor(() => expect(within(document.querySelector<HTMLElement>(`[data-plugin="${USER_PLUGIN.id}"]`)!).getByText(said)).toBeTruthy());
    expect(within(await screen.findByRole('complementary')).getByText(said)).toBeTruthy();
  });

  it('shows one 要开 tag when agentd adds the engine requirement next to the plug-in\'s own', async () => {
    const both: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true }, null, false, [{ ...USER_PLUGIN, requires: ['light_ai', 'light_ai|harness_bridge', 'screen_reading'] }]) }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [both] });
    pluginsOn('light_ai', 'screen_reading');
    await mount('&view=list');
    await waitFor(() => expect(document.querySelector(`[data-plugin="${USER_PLUGIN.id}"]`)).not.toBeNull());
    const tags = [...document.querySelector(`[data-plugin="${USER_PLUGIN.id}"]`)!.querySelectorAll('span, button')].filter((e) => e.children.length === 0 && e.textContent!.startsWith('要开：')).map((e) => e.textContent);
    expect(tags.length).toBeGreaterThan(0);
    expect(tags).toEqual([...new Set(tags)]);
  });

  describe('a user plug-in\'s own rows and state in its details', () => {
    const SLIDER = { key: 'speed', kind: 'slider', title: { 'zh-Hans': '语速', en: 'Speed', ja: '速さ' }, description: null, min: 0, max: 10, step: 1, default: 5, value: 5 } as const;
    const TEXT = { key: 'prefix', kind: 'text', title: { 'zh-Hans': '前缀', en: 'Prefix', ja: '接頭辞' }, description: null, default: '', value: 'old' } as const;
    const open = async (plugin: typeof USER_PLUGIN, put?: MockRoute['handler'], remove?: MockRoute['handler']) => {
      const routes: MockRoute[] = [{ method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true, screen_reading: true }, null, false, [plugin]) }) }];
      if (put) routes.push({ method: 'PUT', path: '/plugins/:id', handler: put });
      if (remove) routes.push({ method: 'DELETE', path: '/plugins/:id', handler: remove });
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
      pluginsOn('light_ai', 'screen_reading');
      await mount(`&item=${encodeURIComponent(plugin.id)}`);
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(panel.textContent).toContain('本地文件'));
      return panel;
    };

    it('moves its slider at once for each key and saves only where it came to rest', async () => {
      const sent: unknown[] = [];
      const panel = await open({ ...USER_PLUGIN, settings: [SLIDER] }, ({ body }) => {
        sent.push(body);
        return new Promise(() => {});
      });
      const range = within(panel).getByRole('slider', { name: '语速' });
      fireEvent.keyDown(range, { key: 'ArrowRight' });
      fireEvent.keyDown(range, { key: 'ArrowRight' });
      expect(range.getAttribute('aria-valuenow')).toBe('7');
      await waitFor(() => expect(sent).toEqual([{ settings: { speed: 7 } }]));
    });

    it('puts back the saved text when agentd does not take the new one', async () => {
      const panel = await open({ ...USER_PLUGIN, settings: [TEXT] }, () => ({ status: 400, body: { error: 'invalid_setting' } }));
      const box = within(panel).getByRole('textbox', { name: '前缀' }) as HTMLInputElement;
      fireEvent.change(box, { target: { value: 'new' } });
      await act(async () => void fireEvent.blur(box));
      await waitFor(() => expect(box.value).toBe('old'));
    });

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
              if (how === 'refused') return r({ status: 400, body: { error: 'invalid_setting' } });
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

    it('says why it cannot run while the AI engine is not ready, though switched on', async () => {
      const panel = await open({ ...USER_PLUGIN, state: 'missing_account' });
      expect(panel.textContent).toContain(i18n.t('userPlugins:why.account'));
      expect(panel.textContent).toContain(i18n.t('settings:feature.state.missing_account'));
    });

    it('keeps the remove window open and busy until agentd answers, and says the plug-in stays when it fails', async () => {
      let answer: (() => void) | undefined;
      await open(USER_PLUGIN, undefined, () => new Promise((r) => void (answer = () => r({ status: 500, body: { error: 'io' } }))));
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: '移除插件…' })));
      const ask = await screen.findByRole('dialog', { name: /移除「截图翻译」/ });
      const ok = within(ask).getByRole('button', { name: '移除' });
      await act(async () => void fireEvent.click(ok));
      await waitFor(() => expect(answer).toBeDefined());
      expect(ok.getAttribute('aria-busy')).toBe('true');
      await act(async () => void answer!());
      expect(await screen.findByText(/插件还在/)).toBeTruthy();
    });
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
