import { expect, it } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import i18next from '../../src/i18n';
import { entriesOf } from '../../src/pages/features/entries';
import { RIGHT } from '../../src/pages/home/rightKeys';
import { pluginState } from '../../src/shell/plugins';
import { resolveWorkRoute } from '../../src/shell/resolveWorkRoute';
import { PLUGIN_OPEN, pluginSaveChanges } from '../../src/shell/switches';

it.each([true, false])('a pending item opens on the tasks page while that is open, with 每日简报 %s', (daily_brief) => {
  const to = (coding_sessions: boolean) => resolveWorkRoute({ ...pluginState({}), light_ai: false, personal_agent: false, coding_sessions, daily_brief }, { kind: 'item', id: 'a' });
  expect([to(true).page, to(false).page]).toEqual(['tasks', 'overview']);
});

it('编码会话 turns its reading on with it', () => {
  expect(pluginSaveChanges('coding_sessions', true)).toEqual({ 'plugins.coding_sessions': true, agent_sessions: true });
});

it('功能 names every place a plug-in is found at, in the words that place shows', () => {
  const placed = (id: string, place: string) => PLUGINS.find((p) => p.id === id)!.entries.some((e) => e.startsWith(`${place}.`));
  for (const k of RIGHT) if (k.plugin && !k.dev) expect(placed(k.plugin, 'home'), k.id).toBe(true);
  for (const id of Object.keys(PLUGIN_OPEN)) expect(placed(id, 'palette'), id).toBe(true);
  const texts = PLUGINS.flatMap((p) => entriesOf({ id: p.id, icon: null, entries: p.entries, requires: [], works_with: [], user: null }, undefined)).map((e) => e.what);
  expect(texts.filter((x) => /\$t\(|featureBoard|[\w]:[\w]/.test(x))).toEqual([]);
  expect(texts).toContain(`「${i18next.t('overview:stats.side.apps')}」页签与排除名单`);
});
