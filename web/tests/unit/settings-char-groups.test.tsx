// 行为 and 画面 on the settings page: the character's rows in their sections and order, a SHOWN_WHEN rule and undo from the toast.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CHAR_SECTIONS, CUSTOM_FOLD, LIGHT_PAD, SHOWN_WHEN, TOUCH_PAIR, type CharTab } from '../../src/pages/character/sections';
import { SETTING_GROUPS } from '../../src/domain/pageTabs';
import { SettingsPage } from '../../src/pages/settings/Page';
import { REGISTRY } from '../../src/pages/settings/registry';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

let bridge: AgenticComplexBridge;

function mount(component: RouteComponent, search: string) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

/** Row ids CHAR_SECTIONS puts in this group's section, as drawn for these saved values: the light pad is one row under 主光源水平角度's id, and
 *  自定义 is shut under a preset. */
function expected(tab: CharTab, saved: Record<string, unknown>, rows: Record<string, unknown>) {
  const shut = saved[CUSTOM_FOLD.tier] !== 'custom';
  return CHAR_SECTIONS.filter((s) => s.tab === tab).map((s) => [
    s.title(),
    s.rows.filter((id) => id in rows && id !== LIGHT_PAD.pitch && id !== LIGHT_PAD.strength && id !== TOUCH_PAIR.pat && (SHOWN_WHEN[id]?.(saved) ?? true)
      && !(shut && id in CUSTOM_FOLD.rows)),
  ]);
}

async function drawn(group: CharTab) {
  mount(SettingsPage, `&group=${group}`);
  const list = await waitFor(() => {
    const el = document.querySelector(`[data-g="list"][data-group="${group}"]`);
    if (!el?.querySelector('[data-stub="SRow"]')) throw new Error('rows not drawn');
    return el as HTMLElement;
  });
  // 角色大小 and 实时负载 are in 画质与性能 but are no @character rows.
  return [...list.querySelectorAll('section')].map((s) => [
    s.getAttribute('aria-label'),
    [...s.querySelectorAll('[data-stub="SRow"]')].map((r) => r.id.replace(/^set-/, '')).filter((id) => id !== 'look-scale' && id !== 'render-load'),
  ]);
}

beforeEach(() => {
  localStorage.clear();
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  localStorage.clear();
});

describe('settings 行为 and 画面', () => {
  it('come right after 通用 in the group tabs', async () => {
    expect(SETTING_GROUPS.slice(0, 3).map((g) => [g.id, g.label])).toEqual([
      ['general', '通用'],
      ['behavior', '角色与桌面'],
      ['render', '画面'],
    ]);
    mount(SettingsPage, '&group=general');
    const tabs = await screen.findByRole('tablist', { name: '设置分组' });
    expect(within(tabs).getAllByRole('tab').slice(0, 3).map((t) => t.textContent)).toEqual(['通用', '角色与桌面', '画面']);
  });

  for (const group of ['behavior', 'render'] as const) {
    it(`draws the ${group} rows in their sections and order, without 仅桌面`, async () => {
      const n = { rows: Object.fromEntries((await bridge.settings.schema()).map((r) => [r.id, r])), saved: (await bridge.settings.read()).saved };
      expect(await drawn(group)).toEqual(expected(group, n.saved, n.rows));
      expect(screen.queryByText('仅桌面')).toBeNull();
    });
  }

  it('keeps the individual render controls in 自定义, shut under a preset and open under 自定义', async () => {
    const ids = async () => (await drawn('render')).flatMap(([, rows]) => rows as string[]);
    const custom = ['rnd.sharpen', 'rnd.detail', 'rnd.scale', 'rnd.texLimit', 'rnd.selfShadow', 'rnd.lights', 'rnd.particles', 'rnd.bloom'];
    expect((await ids()).filter((id) => custom.includes(id))).toEqual([]);
    cleanup();
    await bridge.settings.save({ 'rnd.quality': 'custom' });
    expect(await ids()).toEqual(expect.arrayContaining(custom));
  });

  it('undoes a change from its toast, as the footer says', async () => {
    const before = (await bridge.settings.read()).saved['beh.sit'];
    render(<ToastHost />);
    await drawn('behavior');
    const row = document.getElementById('set-beh.sit')!;
    fireEvent.click(within(row).getByRole('switch'));
    await waitFor(async () => expect((await bridge.settings.read()).saved['beh.sit']).not.toEqual(before));
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(async () => expect((await bridge.settings.read()).saved['beh.sit']).toEqual(before));
  });

  it('files every character row in the search under its group and section', () => {
    for (const s of CHAR_SECTIONS)
      for (const id of s.rows.filter((x) => x !== TOUCH_PAIR.pat)) expect(REGISTRY.find((r) => r.id === id), id).toMatchObject({ group: s.tab, section: s.title() });
  });
});
