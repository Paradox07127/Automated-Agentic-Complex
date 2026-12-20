// A plug-in's details on the 功能 canvas: what turning it off stops, the 「AI 对话」 pair, the state that keeps it from working, links
// that pick a node, the node labels in each language, the demos, where its entries are named, and the jumps to it from 设置.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { demos } from '../../src/pages/features/demos';
import { entriesOf } from '../../src/pages/features/entries';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginOffText } from '../../src/pages/settings/registry';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string, page = FeaturesPage, saved: Record<string, unknown> = {}) {
  await pluginsSaved();
  if (Object.keys(saved).length) await window.agenticComplex!.settings.save(saved as never);
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const node = (id: string) => document.querySelector<HTMLElement>(`[data-node="${id}"]`);
const side = () => screen.getByRole('complementary');
const savedVals = async () => (await window.agenticComplex!.settings.read()).saved;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(async () => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
  await i18n.changeLanguage('zh-Hans');
});

describe('a plug-in\'s details', () => {
  it('warns that turning 「AI 对话」 off stops what runs on the kernel plug-in it takes along', async () => {
    pluginsOn('light_ai', 'harness_bridge', 'personal_agent');
    await mount('&item=plugins.light_ai', FeaturesPage, { kernel: 'codex' });
    await waitFor(() => expect(side().textContent).toContain(i18n.t('featureBoard.stops', { ns: 'settings', names: i18n.t('plugins:personal_agent') })));
  });

  it('offers to turn 「AI 对话」 on while another kernel lacks its bridge, and saves both', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.light_ai', FeaturesPage, { kernel: 'codex' });
    const panel = await screen.findByRole('complementary');
    const key = await within(panel).findByRole('button', { name: /^开启/ });
    await act(async () => void fireEvent.click(key));
    await waitFor(async () => {
      const saved = await savedVals();
      expect([saved[pluginKey('light_ai')], saved[pluginKey('harness_bridge')]]).toEqual([true, true]);
    });
  });

  it('names a missing permission in the header of a feature that is on', async () => {
    window.location.hash = '#/?perms=denied:screenRecording';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    await waitFor(() => expect(side().querySelector('h3')!.textContent).toMatch(/缺 \d+ 项权限/));
  });
});

describe('links and picks on the canvas', () => {
  it('picks the linked card again for a link to another of its rows after a manual pick', async () => {
    pluginsOn();
    const router = await mount('&item=tts');
    await waitFor(() => expect(node('voice')?.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(node('light_ai')!);
    await waitFor(() => expect(node('light_ai')!.getAttribute('aria-pressed')).toBe('true'));
    await act(async () => void (await router.navigate({ to: '/', search: { still: '1', item: 'svc_tts' } })));
    await waitFor(() => expect(node('voice')!.getAttribute('aria-pressed')).toBe('true'));
  });

  it('labels a node with its name and state in the display language\'s own words', async () => {
    await i18n.changeLanguage('en');
    pluginsOn();
    await mount('');
    await waitFor(() => expect(node('voice')).not.toBeNull());
    const label = node('voice')!.getAttribute('aria-label')!;
    expect(label).toContain(i18n.t('plugins:voice'));
    expect(label).not.toContain('，');
  });

  it.each([
    ['prereq', 'daily_brief'],
    ['perm', 'screen_awareness'],
  ])('opens the %s demo on the %s card', async (name, card) => {
    const params = demos.find((d) => d.name === name)!.params as Record<string, string>;
    window.location.hash = `#/?${new URLSearchParams(params)}`;
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn();
    await mount(`&${new URLSearchParams(params)}`);
    await waitFor(() => expect(node(card)?.getAttribute('aria-pressed')).toBe('true'));
  });
});

describe('where a plug-in shows up', () => {
  it('spells the dispatch shortcut for the Windows shell', () => {
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform: 'windows' };
    const palette = entriesOf('personal_agent').map((e) => e.what).find((w) => w.includes('N'))!;
    expect(palette).toContain('Ctrl+N');
    expect(palette).not.toContain('⌘');
  });
});

describe('jumps from 设置 to 功能', () => {
  beforeEach(() => pluginsOn());

  it('keeps every row id on 隐私与数据 unique', async () => {
    await mount('&group=privacy', SettingsPage);
    await screen.findByRole('region', { name: '外发总览' });
    const ids = [...document.querySelectorAll('[id^="set-"]')].map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it.each(['privacy', 'keys'])('gives each jump row on %s a description', async (group) => {
    await mount(`&group=${group}`, SettingsPage);
    const jumps = await screen.findAllByRole('button', { name: /在「功能」里设置/ });
    expect(jumps.length).toBeGreaterThan(0);
    for (const b of jumps) {
      const row = b.closest<HTMLElement>('[data-stub="SRow"]')!;
      const desc = row.getAttribute('aria-describedby');
      expect(desc, row.id).not.toBeNull();
      expect(document.getElementById(desc!)?.textContent, row.id).toBeTruthy();
    }
  });

  it('sends a kernel row\'s owner to the 「AI 对话」 switch on 功能', () => {
    expect(pluginOffText('harness_bridge')).toContain(i18n.t('common:nav.features'));
  });
});
