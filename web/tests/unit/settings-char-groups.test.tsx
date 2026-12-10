// 行为 and 画面 on the settings page: the character's rows in their sections and order, a SHOWN_WHEN rule, undo from the toast, and the 角色 rail without 设定.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { CHAR_SECTIONS, LIGHT_PAD, SHOWN_WHEN, type CharTab } from '../../src/pages/character/sections';
import { SETTING_GROUPS } from '../../src/pages/settings/groups';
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

/** Row ids CHAR_SECTIONS puts in this group's section, as drawn for these saved values: the light pad is one row under 主光源水平角度's id. */
function expected(tab: CharTab, saved: Record<string, unknown>, rows: Record<string, unknown>) {
  return CHAR_SECTIONS.filter((s) => s.tab === tab).map((s) => [
    s.title(),
    s.rows.filter((id) => id in rows && id !== LIGHT_PAD.pitch && (SHOWN_WHEN[id]?.(saved) ?? true)),
  ]);
}

async function drawn(group: CharTab) {
  mount(SettingsPage, `&group=${group}`);
  const list = await waitFor(() => {
    const el = document.querySelector(`[data-g="list"][data-group="${group}"]`);
    if (!el?.querySelector('[data-stub="SRow"]')) throw new Error('rows not drawn');
    return el as HTMLElement;
  });
  // 角色大小 heads 画质与性能 but is no @character row.
  return [...list.querySelectorAll('section')].map((s) => [
    s.getAttribute('aria-label'),
    [...s.querySelectorAll('[data-stub="SRow"]')].map((r) => r.id.replace(/^set-/, '')).filter((id) => id !== 'look-scale'),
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
      ['behavior', '行为'],
      ['render', '画面'],
    ]);
    mount(SettingsPage, '&group=general');
    const tabs = await screen.findByRole('tablist', { name: '设置分组' });
    expect(within(tabs).getAllByRole('tab').slice(0, 3).map((t) => t.textContent)).toEqual(['通用', '行为', '画面']);
  });

  for (const group of ['behavior', 'render'] as const) {
    it(`draws the ${group} rows in their sections and order, without 仅桌面`, async () => {
      const n = { rows: Object.fromEntries((await bridge.settings.schema()).map((r) => [r.id, r])), saved: (await bridge.settings.read()).saved };
      expect(await drawn(group)).toEqual(expected(group, n.saved, n.rows));
      expect(screen.queryByText('仅桌面')).toBeNull();
    });
  }

  it('shows 锐化 only while 画质总档 is 自定义', async () => {
    const ids = async () => (await drawn('render')).flatMap(([, rows]) => rows as string[]);
    expect(await ids()).not.toContain('rnd.sharpen');
    cleanup();
    await bridge.settings.save({ 'rnd.quality': 'custom' });
    expect(await ids()).toContain('rnd.sharpen');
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
      for (const id of s.rows) expect(REGISTRY.find((r) => r.id === id), id).toMatchObject({ group: s.tab, section: s.title() });
  });
});

describe('角色 page after the move', () => {
  it('has no 设定 in its rail', async () => {
    mount(CharacterPage, '');
    const rail = await screen.findByRole('navigation', { name: '角色分区' });
    expect(within(rail).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['总览', '外观', '动作', '声线', 'MMD']);
  });

});
