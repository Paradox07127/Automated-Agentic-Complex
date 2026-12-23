import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string, page = FeaturesPage) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const node = (id: string) => document.querySelector<HTMLElement>(`[data-node="${id}"]`);
const side = () => screen.getByRole('complementary');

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

  it('greys a switched-off node\'s rows under 开启后可设置', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.screen_reading');
    const panel = await screen.findByRole('complementary');
    await waitFor(() => expect(panel.textContent).toContain('开启后可设置'));
    expect(panel.querySelector('[data-row="shot"][aria-disabled="true"], [data-row="shot"][data-disabled]')).not.toBeNull();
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

  it('opens a link to 附带截图 on the card that is on, else on 屏幕识读, and stays on it when it is turned off there', async () => {
    const opened = async () => {
      await screen.findByRole('complementary');
      return ['screen_reading', 'computer_use'].filter((id) => node(id)!.getAttribute('aria-pressed') === 'true');
    };
    for (const [on, card] of [[[], 'screen_reading'], [['screen_reading', 'computer_use'], 'screen_reading'], [['computer_use'], 'computer_use']] as const) {
      pluginsOn('light_ai', ...on);
      await mount('&item=shot');
      await waitFor(async () => expect(await opened()).toEqual([card]));
      if (card === 'screen_reading') cleanup();
    }
    await act(async () => void fireEvent.click(within(side()).getByRole('button', { name: '关闭' })));
    await waitFor(async () => expect((await window.agenticComplex!.settings.read()).saved[pluginKey('computer_use')]).toBe(false));
    expect(await opened()).toEqual(['computer_use']);
  });

  it('picks 语音 for a link that names the voice plug-in by its id, its switch or a row of its card', async () => {
    for (const item of ['voice', 'plugins.voice', 'tts']) {
      pluginsOn('light_ai');
      await mount(`&item=${item}`);
      await screen.findByRole('complementary');
      await waitFor(() => expect(node('voice')!.getAttribute('aria-pressed')).toBe('true'));
      cleanup();
    }
  });

  it('turns a locked feature on together with its prerequisite', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), false])));
    await mount('&item=plugins.external_access');
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: /^连同.*AI 对话.*一起开启/ })));
    const saved = (await window.agenticComplex!.settings.read()).saved;
    expect([saved[pluginKey('light_ai')], saved[pluginKey('external_access')]]).toEqual([true, true]);
  });

  it('offers a direct 打开 button in details for features with PLUGIN_OPEN and disables it while off', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.daily_brief');
    const panel = await screen.findByRole('complementary');
    const closed = within(panel).getByRole('button', { name: '打开' });
    expect(closed.getAttribute('aria-disabled')).toBe('true');
    cleanup();
    pluginsOn('light_ai');
    await mount('&item=plugins.light_ai');
    const aiPanel = await screen.findByRole('complementary');
    const open = within(aiPanel).getByRole('button', { name: '打开' });
    expect(open.hasAttribute('aria-disabled')).toBe(false);
    fireEvent.click(open);
    expect(window.location.hash.replace(/\?$/, '')).toBe('#/chat');
  });
  it('lists a permission a feature only asks for under 系统权限, marked optional', async () => {
    pluginsOn();
    await mount('&item=plugins.coding_sessions');
    const panel = await screen.findByRole('complementary');
    await waitFor(() => expect(panel.textContent).toContain('自动化（终端） · 可选'));
    expect(panel.textContent).not.toContain('无需权限');
    cleanup();
    pluginsOn();
    await mount('&item=plugins.voice');
    const voice = await screen.findByRole('complementary');
    await waitFor(() => expect(voice.textContent).toContain('输入监控 · 可选'));
    expect(voice.textContent).not.toContain('麦克风 · 可选');
  });

  it('closes a node\'s details on Esc from inside them and gives focus back to the node, without the page going up a level', async () => {
    pluginsOn('light_ai');
    await mount('');
    await waitFor(() => expect(node('voice')).not.toBeNull());
    node('voice')!.focus();
    fireEvent.click(node('voice')!);
    const panel = await screen.findByRole('complementary', { name: '语音' });
    const inside = within(panel).getAllByRole('button')[0]!;
    inside.focus();
    // The command bar goes up a level on an Esc that reaches the window not handled.
    let up = false;
    const bar = (e: KeyboardEvent) => void (e.key === 'Escape' && !e.defaultPrevented && (up = true));
    window.addEventListener('keydown', bar);
    try {
      fireEvent.keyDown(inside, { key: 'Escape' });
    } finally {
      window.removeEventListener('keydown', bar);
    }
    expect(up).toBe(false);
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(node('voice'));
  });

  it('shows the goal filter and a feature\'s setup tier and guide key in English with no Chinese left', async () => {
    await act(() => i18n.changeLanguage('en'));
    try {
      pluginsOn('light_ai');
      await mount('&item=plugins.light_ai');
      const panel = await screen.findByRole('complementary');
      const goals = screen.getByRole('group', { name: 'Highlight by goal' });
      expect([...goals.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['All', 'Chat & Voice', 'Work on Screen Together', 'Coding Tools', 'Dance & Cards']);
      expect(within(panel).getByRole('button', { name: 'Deployment guide' })).toBeTruthy();
      expect(panel.querySelector('h3')!.textContent).toContain('Needs model account');
      const cjk = /[\u4e00-\u9fff]/;
      expect(goals.textContent).not.toMatch(cjk);
      expect(panel.querySelector('h3')!.textContent).not.toMatch(cjk);
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });
});

describe('设置 without the plug-ins\' own rows', () => {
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

  it('finds a moved row in the search and lands on its feature\'s details', async () => {
    await mount('&group=general&q=按住说话', SettingsPage);
    window.location.hash = '';
    fireEvent.click(await screen.findByRole('button', { name: /按住说话/ }));
    expect(window.location.hash).toMatch(/^#\/features\?item=hk_ptt/);
    cleanup();
    await mount('&item=hk_ptt');
    await waitFor(() => expect(side().querySelector('[data-row="hk_ptt"]')).not.toBeNull());
    expect(node('voice')!.getAttribute('aria-pressed')).toBe('true');
  });
});
