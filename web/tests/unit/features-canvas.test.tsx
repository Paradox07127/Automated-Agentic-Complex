// 功能 as a canvas: sections and prerequisite wires from protocol/plugins/plugins.json, a node's details with its own rows and
// its switch, the plug-in rows gone from 设置, and the places a switched-off plug-in leaves greyed.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { featureGraph, homeLayout, SECTION_OF, SECTIONS } from '../../src/pages/features/graph';
import { SettingsPage } from '../../src/pages/settings/Page';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { DEFAULT_PLUGINS, pluginKey, type PluginId } from '../../src/shell/plugins';
import { visibleRoutes } from '../../src/shell/registry';
import { layout } from '../../src/ui/canvas';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

const ITEMS = PLUGINS.map((p) => ({ id: p.id as string, requires: p.requires as readonly string[] }));
const offAll = () => false;

/** The wires the canvas draws for these switches, with their lit or grey state. */
function drawn(items: typeof ITEMS, on: (id: string) => boolean) {
  const g = featureGraph(items, on);
  const at = homeLayout(items);
  const boxes = g.nodes.map((n) => ({ id: n.id, ...at[n.id]!, w: 10, h: 10, state: n.state }));
  return new Map(layout(boxes, g.joins, g.wires).wires.map((w) => [w.id, w.state]));
}

describe('功能 graph from plugins.json', () => {
  it('puts every plug-in into the one section its table names, in six sections', () => {
    const g = featureGraph(ITEMS, offAll);
    expect(g.sections.map((s) => s.id)).toEqual(SECTIONS.map((s) => s.id));
    expect(g.sections).toHaveLength(6);
    for (const p of PLUGINS) expect(g.sections.filter((s) => s.members.includes(p.id)).map((s) => s.id)).toEqual([SECTION_OF[p.id]]);
    expect(g.sections.find((s) => s.id === 'custom')!.members).toEqual([]);
  });

  it('drops a plug-in the table does not name into 自定义插件, wired to what it requires', () => {
    const items = [...ITEMS, { id: 'shot_translate', requires: ['screen_reading'] }];
    const g = featureGraph(items, offAll);
    expect(g.sections.find((s) => s.id === 'custom')!.members).toEqual(['shot_translate']);
    expect(g.wires).toContainEqual({ from: 'screen_reading', to: 'shot_translate', state: 'off' });
  });

  it('draws one wire per single prerequisite and one any-one join per set of alternatives, lit while the prerequisite is on', () => {
    const singles = PLUGINS.flatMap((p) => (p.requires as readonly string[]).filter((r) => !r.includes('|')).map((r) => `${r}>${p.id}`));
    const anyOf = new Set(PLUGINS.flatMap((p) => (p.requires as readonly string[]).filter((r) => r.includes('|'))));
    const g = featureGraph(ITEMS, offAll);
    expect(g.wires.map((w) => `${w.from}>${w.to}`).sort()).toEqual(singles.sort());
    expect(g.joins).toHaveLength(anyOf.size);

    const off = drawn(ITEMS, offAll);
    expect([...off.values()].every((s) => s === 'off')).toBe(true);
    const aware = drawn(ITEMS, (id) => id === 'screen_awareness');
    expect(aware.get('screen_awareness>daily_brief')).toBe('lit');
    const chat = drawn(ITEMS, (id) => id === 'light_ai');
    const fromChat = [...chat].filter(([id]) => id.startsWith('light_ai>'));
    expect(fromChat.length).toBeGreaterThan(0);
    expect(fromChat.every(([, s]) => s === 'lit')).toBe(true);
    // Through the joins every plug-in that takes 「AI 对话」 as one alternative gets a lit wire.
    for (const p of PLUGINS.filter((x) => (x.requires as readonly string[]).some((r) => r.split('|').includes('light_ai'))))
      expect([...chat].some(([id, s]) => id.endsWith(`>${p.id}`) && s === 'lit')).toBe(true);
  });

  it('locks a node whose prerequisite is off, and frees it once that is on', () => {
    const state = (on: (id: string) => boolean) => featureGraph(ITEMS, on).nodes.find((n) => n.id === 'daily_brief')!.state;
    expect(state(offAll)).toBe('lock');
    expect(state((id) => id === 'screen_awareness')).toBe('off');
    expect(state((id) => id === 'screen_awareness' || id === 'daily_brief')).toBe('lit');
  });
});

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

  it('opens a node\'s details with its own settings rows, its hot keys among them', async () => {
    pluginsOn();
    await mount('');
    await waitFor(() => expect(node('screen_reading')).not.toBeNull());
    fireEvent.click(node('screen_reading')!);
    const panel = side();
    await waitFor(() => expect(panel.querySelector('[data-row="shot"]')).not.toBeNull());
    expect(panel.querySelector('[data-row="hk_look"]')).not.toBeNull();
    expect(panel.querySelector('[data-row="hk_sel"]')).not.toBeNull();
  });

  it('greys a switched-off node\'s rows under 开启后可设置', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.screen_reading');
    const panel = await screen.findByRole('complementary');
    await waitFor(() => expect(panel.textContent).toContain('开启后可设置'));
    expect(panel.querySelector('[data-row="shot"][aria-disabled="true"], [data-row="shot"][data-disabled]')).not.toBeNull();
  });

  it('turns a feature on from its yellow key: the key turns to 关闭 and what it frees can be turned on', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.screen_awareness');
    await waitFor(() => expect(node('daily_brief')?.dataset.state).toBe('lock'));
    const panel = await screen.findByRole('complementary');
    expect(within(panel).getByRole('button', { name: /^开启/ }).dataset.variant).toBe('primary');
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: /^开启/ })));
    // The screen's one yellow key is for turning on; turning off is the dark capsule.
    await waitFor(() => expect(within(side()).getByRole('button', { name: /^关闭/ }).dataset.variant).toBe('secondary'));
    expect(await window.agenticComplex!.settings.read().then((r) => r.saved[pluginKey('screen_awareness')])).toBe(true);
    await waitFor(() => expect(node('daily_brief')?.dataset.state).toBe('off'));
  });

  it('turns a locked feature on together with its prerequisite', async () => {
    pluginsOn('light_ai');
    await mount('&item=plugins.daily_brief');
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: /^连同屏幕感知一起开启/ })));
    const saved = (await window.agenticComplex!.settings.read()).saved;
    expect([saved[pluginKey('screen_awareness')], saved[pluginKey('daily_brief')]]).toEqual([true, true]);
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

  it('keeps on 按键 and 隐私与数据 one jump to 功能 in place of a plug-in\'s rows', async () => {
    await mount('&group=keys', SettingsPage);
    await screen.findByRole('region', { name: '全局快捷键' });
    for (const id of ['hk_ptt', 'hk_talk', 'hk_look', 'hk_sel']) expect(document.querySelector(`[data-row="${id}"]`)).toBeNull();
    expect(document.querySelector('[data-row="hk_quick"]')).not.toBeNull();
    window.location.hash = '';
    fireEvent.click(screen.getAllByRole('button', { name: /在「功能」里设置/ })[0]!);
    expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.voice\b/);
    cleanup();

    await mount('&group=privacy', SettingsPage);
    await screen.findByRole('region', { name: '外发总览' });
    for (const id of ['exclude', 'delrecent', 'delact']) expect(document.querySelector(`[data-row="${id}"]`)).toBeNull();
    expect(screen.getAllByRole('button', { name: /在「功能」里设置/ }).length).toBeGreaterThan(0);
  });

  it('finds a moved row in the search and lands on its feature\'s details', async () => {
    await mount('&group=general&q=按住语音输入', SettingsPage);
    window.location.hash = '';
    fireEvent.click(await screen.findByRole('button', { name: /按住语音输入/ }));
    expect(window.location.hash).toMatch(/^#\/features\?item=hk_ptt/);
    cleanup();
    await mount('&item=hk_ptt');
    await waitFor(() => expect(side().querySelector('[data-row="hk_ptt"]')).not.toBeNull());
    expect(node('voice')!.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('places of a switched-off plug-in', () => {
  it('lists ⌘K\'s 档案 greyed with where to turn on 「AI 对话」', () => {
    const off = { ...DEFAULT_PLUGINS, light_ai: false } as Record<PluginId, boolean>;
    const facts = paletteItems('档案', visibleRoutes(false), undefined, {}, {}, off).find((i) => i.key === 'place-facts');
    expect(facts?.run.kind).toBe('off');
    expect(facts?.hint).toContain('AI 对话');
  });
});
