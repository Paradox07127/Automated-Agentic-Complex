import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { pluginsBody, STAGED_PLUGIN, USER_PLUGIN } from '../../src/mock/plugins';
import { FeaturesPage } from '../../src/pages/features/Page';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';

async function mount(search = '') {
  await pluginsSaved();
  mountPage(FeaturesPage, `/?still=1${search}`, { toasts: true });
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
      expect(ask.textContent).toContain('无法撤销');
      await act(async () => void fireEvent.click(within(ask).getByRole('button', { name: '移除' })));
      await waitFor(() => expect(node(USER_PLUGIN.id)).toBeNull());
    });

    it('names what only a newer app can use, and offers the rest as usual', async () => {
      const table = { ...USER_PLUGIN, skipped: [{ name: { 'zh-Hans': '听一段', en: 'Listen', ja: '聞く' }, reason: 'actions.inputs' }] };
      const read: MockRoute = { method: 'GET', path: '/plugins', handler: () => ({ status: 200, body: pluginsBody({ light_ai: true, screen_reading: true }, null, false, [table]) }) };
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [read] });
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(panel.textContent).toContain('听一段这一项要更新的 Agentic Complex 才能用'));
      expect(panel.textContent).toContain('翻译截图');
    });

    it('calls no permission missing while the shell has not answered', async () => {
      vi.spyOn(window.agenticComplex!.permissions, 'status').mockReturnValue(new Promise(() => {}));
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      const panel = await screen.findByRole('complementary');
      await waitFor(() => expect(panel.textContent).toContain('屏幕录制'));
      expect(panel.textContent).not.toContain('屏幕录制 · 未授权');
    });

    it('keeps a plug-in’s own settings disabled while it is off', async () => {
      await mount(`&item=${USER_PLUGIN.id}`);
      const panel = await screen.findByRole('complementary', { name: '截图翻译' });
      const setting = () => within(panel).getByRole('group', { name: '翻成' });
      await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: '关闭' })));
      await waitFor(() => expect(within(panel).getByRole('button', { name: '开启' })).toBeTruthy());
      expect(setting().getAttribute('aria-disabled')).toBe('true');
      await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: '开启' })));
      await waitFor(() => expect(setting().getAttribute('aria-disabled')).toBeNull());
    });

    it('makes a plug-in with the form, turns on what it reads with, and edits it with the same form', async () => {
      pluginsOn('light_ai');
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '新建插件…' })));
      let form = await screen.findByRole('dialog', { name: '新建插件' });
      fireEvent.change(within(form).getByRole('textbox', { name: '名字' }), { target: { value: '改得客气点' } });
      fireEvent.change(within(form).getByRole('textbox', { name: '问法' }), { target: { value: '改得客气一些' } });
      expect(within(form).getByRole('button', { name: '保存' })).toBeTruthy();
      fireEvent.click(within(form).getByRole('radio', { name: '选中的文字' }));
      await act(async () => void fireEvent.click(within(form).getByRole('button', { name: '保存并打开屏幕识读' })));
      const panel = await screen.findByRole('complementary', { name: '改得客气点' });
      expect((await window.agenticComplex!.settings.read()).saved['plugins.screen_reading']).toBe(true);
      await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: '编辑…' })));
      form = await screen.findByRole('dialog', { name: '编辑「改得客气点」' });
      expect((within(form).getByRole('textbox', { name: '问法' }) as HTMLTextAreaElement).value).toBe('改得客气一些');
      expect(within(form).getByRole('radio', { name: '选中的文字' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.change(within(form).getByRole('textbox', { name: '名字' }), { target: { value: '解释一下' } });
      await act(async () => void fireEvent.click(within(form).getByRole('button', { name: '保存' })));
      expect(await screen.findByRole('complementary', { name: '解释一下' })).toBeTruthy();
      expect(document.querySelectorAll('[data-node^="mine."]')).toHaveLength(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('names an AI engine that is off on the form too, and turns it on with the save', async () => {
      setPlugins({ 'plugins.light_ai': false });
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '新建插件…' })));
      const form = await screen.findByRole('dialog', { name: '新建插件' });
      fireEvent.change(within(form).getByRole('textbox', { name: '名字' }), { target: { value: '解释' } });
      fireEvent.change(within(form).getByRole('textbox', { name: '问法' }), { target: { value: '解释一下' } });
      await act(async () => void fireEvent.click(within(form).getByRole('button', { name: /^保存并打开/ })));
      await screen.findByRole('complementary', { name: '解释' });
      expect((await window.agenticComplex!.settings.read()).saved['plugins.light_ai']).toBe(true);
    });

    it('asks for screenshots where a feature it turns on with the AI engine reads the screen', async () => {
      setPlugins({ 'plugins.light_ai': false });
      await window.agenticComplex!.settings.save({ shot: false });
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
      const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
      await act(async () => void fireEvent.click(within(pop).getByRole('button', { name: /一起安装并开启$/ })));
      const card = await screen.findByRole('dialog', { name: /^开启 .*屏幕识读$/ });
      expect((await window.agenticComplex!.settings.read()).saved['plugins.screen_reading']).not.toBe(true);
      await act(async () => void fireEvent.click(within(card).getByRole('switch', { name: '附带截图' })));
      await act(async () => void fireEvent.click(within(card).getByRole('button', { name: '开启' })));
      await waitFor(async () => expect((await window.agenticComplex!.settings.read()).saved).toMatchObject({ 'plugins.light_ai': true, 'plugins.screen_reading': true, shot: true }));
    });

    it('keeps the form and its words when agentd refuses the save', async () => {
      const real = window.agenticComplex!.agentd.request;
      vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(((method: 'GET', path: string, body: unknown) =>
        path === '/plugins' && (method as string) === 'POST' ? Promise.resolve({ status: 500, body: null, error: { code: 'internal' } }) : real(method, path, body)) as typeof real);
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '新建插件…' })));
      const form = await screen.findByRole('dialog', { name: '新建插件' });
      fireEvent.change(within(form).getByRole('textbox', { name: '名字' }), { target: { value: '解释' } });
      fireEvent.change(within(form).getByRole('textbox', { name: '问法' }), { target: { value: '解释这一段' } });
      await act(async () => void fireEvent.click(within(form).getByRole('button', { name: '保存' })));
      await screen.findByText(/^未能保存/);
      expect((within(form).getByRole('textbox', { name: '问法' }) as HTMLTextAreaElement).value).toBe('解释这一段');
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

    it.each(['取消', 'Esc'])('%s in the confirm window installs nothing', async (how) => {
      const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
      const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
      await act(async () => void (how === 'Esc' ? fireEvent.keyDown(document.activeElement!, { key: 'Escape' }) : fireEvent.click(within(pop).getByRole('button', { name: '取消' }))));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(request.mock.calls.filter(([, path]) => path.startsWith('/plugins/install/')).map((c) => c[2])).toEqual([{ confirm: false }]);
    });

    it('installing a plug-in turns on the features it needs', async () => {
      pluginsOn('light_ai');
      await mount();
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '导入插件…' })));
      const pop = await screen.findByRole('dialog', { name: '安装插件「礼貌改写」' });
      await act(async () => void fireEvent.click(within(pop).getByRole('button', { name: '连同屏幕识读一起安装并开启' })));
      await waitFor(async () => expect((await window.agenticComplex!.settings.read()).saved['plugins.screen_reading']).toBe(true));
    });

    it('a removal is sent once, and one agentd refuses says so and keeps the plug-in', async () => {
      const real = window.agenticComplex!.agentd.request;
      let answer: (() => void) | undefined;
      const request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(((method: 'GET', path: string, body: unknown) =>
        (method as string) === 'DELETE' ? new Promise((r) => (answer = () => r({ status: 500, body: null, error: { code: 'internal' } }))) : real(method, path, body)) as typeof real);
      await mount(`&item=${encodeURIComponent(USER_PLUGIN.id)}`);
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '移除插件…' })));
      const key = within(await screen.findByRole('dialog', { name: /移除「截图翻译」/ })).getByRole('button', { name: '移除' });
      await act(async () => void fireEvent.click(key));
      await act(async () => void fireEvent.click(key));
      expect(request.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
      await act(async () => answer!());
      await screen.findByText(/^未能移除/);
      expect(node(USER_PLUGIN.id)).not.toBeNull();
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
    expect(pop.textContent).toContain('这一版新增：屏幕录制、使用时最前面窗口的文字（读不到文字时用截图）');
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
      else await screen.findAllByText(/^未能保存/);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(box.value).toBe('AB');
      if (how === 'taken') return;
      // Left alone, a refused text goes back to the saved one.
      await act(async () => void fireEvent.blur(box));
      await act(async () => void answer!());
      await waitFor(() => expect(box.value).toBe('old'));
    });
  });
});
