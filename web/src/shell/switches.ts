import { type PluginId, PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import i18next from '../i18n';
import type { NavTarget } from './nav';
import { pluginKey, type PluginState } from './plugins';
import type { PageRoute } from './types';

/** Why an entry is 已关闭 while its plug-in is off. */
export const offReason = (id: PluginId) => i18next.t('shell:switches.offReason', { name: i18next.t(`plugins:${id}`) });

/** A plug-in's card on 功能. */
export const switchRoute = (id: PluginId): NavTarget => ({ page: 'features', item: pluginKey(id) });

/** Where 「打开」 on a plug-in's card and ⌘K's 「打开 X」 go: the place its feature is used. Plug-ins that work in the background have none. */
export const PLUGIN_OPEN: Partial<Record<PluginId, NavTarget>> = {
  light_ai: { page: 'chat' },
  voice: { page: 'character', pane: 'voice' },
  daily_brief: { page: 'overview' },
  personal_agent: { page: 'tasks' },
  coding_sessions: { page: 'tasks' },
  motion_generation: { page: 'character', pane: 'motion', view: 'generate' },
  motion_capture: { page: 'character', pane: 'mmd', view: 'mocap' },
  dance: { page: 'character', pane: 'mmd' },
};

/** The values saving plug-in `id`'s switch writes: 编码会话 turns its one reading on with it (turning that reading off deletes what it
 *  recorded, so only its card, which asks first, does). */
export const pluginSaveChanges = (id: PluginId, on: boolean): Record<string, boolean> =>
  ({ [pluginKey(id)]: on, ...(id === 'coding_sessions' && on && { agent_sessions: true }) });

/** `a|b` as「A 或 B」. */
const eitherText = (item: string) =>
  item.split('|').map((p): string => i18next.t(`plugins:${p as PluginId}`)).reduce((a, b) => i18next.t('settings:feature.or', { a, b }));

/** 需要先开启 these `requires` items. */
export const prerequisiteReason = (unmet: readonly string[]) =>
  i18next.t('settings:feature.why.prerequisite', { names: unmet.map(eitherText).join(i18next.t('settings:listSep')) });

/** The `requires` items none of whose `a|b` parts is on. */
export const unmet = (requires: readonly string[], on: (id: string) => boolean): string[] => requires.filter((item) => !item.split('|').some(on));

export const unmetRequires = (id: PluginId, plugins: PluginState): string[] =>
  unmet(PLUGINS.find((p) => p.id === id)!.requires, (p) => plugins[p as PluginId]);

/** Why a place cannot be used and the card that fixes it: the plug-in's own while it is off, else its first missing prerequisite's. */
export interface Blocked {
  reason: string;
  to: NavTarget;
  prerequisite: boolean;
}

function block(id: PluginId, on: boolean, plugins: PluginState): Blocked | undefined {
  if (!on) return { reason: offReason(id), to: switchRoute(id), prerequisite: false };
  const lacks = unmetRequires(id, plugins);
  return lacks.length > 0 ? { reason: prerequisiteReason(lacks), to: switchRoute(lacks[0]!.split('|')[0] as PluginId), prerequisite: true } : undefined;
}

export const pluginBlock = (id: PluginId, plugins: PluginState): Blocked | undefined => block(id, plugins[id], plugins);

/** What keeps a page from use: undefined while one of its plug-ins is usable, else a prerequisite of one that is on, else the first's switch. */
export function routeBlock(r: Pick<PageRoute, 'pluginsAny'>, plugins: PluginState): Blocked | undefined {
  const blocks = (r.pluginsAny ?? []).map((p) => block(p, plugins[p], plugins));
  if (blocks.length === 0 || blocks.some((b) => !b)) return undefined;
  return blocks.find((b) => b!.prerequisite) ?? blocks[0];
}

export const routeOff = (r: Pick<PageRoute, 'pluginsAny'>, plugins: PluginState): string | undefined => routeBlock(r, plugins)?.reason;
