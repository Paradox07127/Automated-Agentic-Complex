import { describe, expect, it } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { SETTING_GROUPS } from '../../src/domain/pageTabs';
import { demos } from '../../src/pages/settings/demos';
import { DRAFT_SECTION, groupOf, REGISTRY, SECTION_GROUP } from '../../src/pages/settings/registry';
import { switchRoute } from '../../src/shell/switches';

const TABS = ['general', 'behavior', 'render', 'perm', 'kernel', 'privacy', 'keys', 'about'];
const GONE = ['speak', 'services'];

describe('settings tabs', () => {
  it('are the eight tabs in order', () => {
    expect(SETTING_GROUPS.map((g) => g.id)).toEqual(TABS);
  });

  it('hold every registry row, or the row lives on another page', () => {
    for (const r of REGISTRY) expect(TABS.includes(r.group) || r.group.startsWith('@'), r.id).toBe(true);
  });

  it('are the only groups the switch links and demos name', () => {
    const linked = [
      ...PLUGINS.map((p) => switchRoute(p.id)).map((t) => (t.page === 'settings' ? t.group : undefined)),
      ...demos.map((d) => d.params.group),
    ].filter((g): g is string => g != null);
    for (const g of linked) expect(GONE).not.toContain(g);
    for (const g of linked) expect(TABS, g).toContain(g);
  });

  it('mark each draft on the tab that holds its row', () => {
    for (const section of new Set(Object.values(DRAFT_SECTION))) expect(TABS, section).toContain(SECTION_GROUP[section]);
    for (const [row, section] of Object.entries(DRAFT_SECTION)) {
      const g = groupOf(row);
      if (g) expect(SECTION_GROUP[section], row).toBe(g);
    }
  });
});
