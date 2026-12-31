// A settings row's line is looked up by the row's id, so a row without a text draws an empty foot and no check of the tables tells.
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { SETTINGS } from '../../../protocol/settings/settings.generated.mts';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SETTING_GROUPS } from '../../src/domain/pageTabs';
import { SettingsPage } from '../../src/pages/settings/Page';
import { REGISTRY } from '../../src/pages/settings/registry';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(() => {
  cleanup();
  setDevMode(false);
  pluginsReset();
  delete window.agenticComplex;
});

/** A shortcut's name is the action itself. */
const SHORTCUTS = new Set<string>(SETTINGS.filter((s) => s.kind === 'hotkey').map((s) => s.id));
const EXPLAINED = new Set(REGISTRY.map((r) => r.id).filter((id) => !SHORTCUTS.has(id)));

it('every setting on each tab says in one line what it does, those of 半身 too', async () => {
  const bare: string[] = [];
  for (const [group, framing] of [...SETTING_GROUPS.map((g) => [g.id, 'full']), ['render', 'bust']] as const) {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    setDevMode(true);
    await pluginsSaved();
    await getBridge().settings.save({ 'beh.framing': framing });
    const client = createQueryClient();
    const { container } = mountPage(SettingsPage, `/?still=1&group=${group}`, { client });
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-stub="SRow"][data-row]')];
    await waitFor(() => {
      expect(rows().length).toBeGreaterThan(0);
      expect(client.isFetching()).toBe(0);
    });
    for (const fold of container.querySelectorAll('[data-stub="Fold"] button[aria-expanded="false"]')) fireEvent.click(fold);
    bare.push(...rows().map((r) => r.dataset.row!).filter((id) => EXPLAINED.has(id) && !document.getElementById(`set-${id}-desc`)?.textContent).map((id) => `${group} ${framing}: ${id}`));
    cleanup();
  }
  expect(bare).toEqual([]);
});
