import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import i18next from '../i18n';
import type { NavTarget } from './nav';
import { pluginKey, type PluginId, type PluginState } from './plugins';
import type { PageRoute } from './types';

/** Why an entry is 已关闭 while its plug-in is off. harness_bridge has no switch of its own: picking another kernel than Pi turns it on. */
export const offReason = (id: PluginId) =>
  id === 'harness_bridge' ? i18next.t('shell:switches.harnessBridgeOff') : i18next.t('shell:switches.offReason', { name: i18next.t(`plugins:${id}`) });

/** A plug-in's card on 功能; for harness_bridge the kernel table in 设置, where picking another kernel than Pi turns it on. */
export const switchRoute = (id: PluginId): NavTarget =>
  id === 'harness_bridge' ? { page: 'settings', group: 'kernel', item: 'kernel' } : { page: 'features', item: pluginKey(id) };

/** Where 「打开」 on a plug-in's card and ⌘K's 「打开 X」 go: the place its feature is used. Plug-ins that work in the background have none. */
export const PLUGIN_OPEN: Partial<Record<PluginId, NavTarget>> = {
  light_ai: { page: 'chat' },
  voice: { page: 'character', pane: 'voice' },
  daily_brief: { page: 'overview' },
  personal_agent: { page: 'tasks' },
  coding_sessions: { page: 'tasks' },
  motion_generation: { page: 'character', pane: 'motion', view: 'generate' },
  motion_capture: { page: 'character', pane: 'mmd', view: 'mocap' },
  scene_studio: { page: 'character', pane: 'look' },
  card_game: { page: 'play' },
};

/** Whether 对话 runs: on light_ai or, for another kernel, harness_bridge. */
export const chatRuns = (plugins: PluginState): boolean => plugins.light_ai || plugins.harness_bridge;

/** Whether a plug-in's place can be used; light_ai's is 对话. */
export const openable = (id: PluginId, plugins: PluginState): boolean => (id === 'light_ai' ? chatRuns(plugins) : plugins[id]);

/** The first plug-in the kernel runs on that `on` finds off: Pi runs on light_ai alone, any other kernel on harness_bridge too
 *  (agentd integration.py available_backends). */
export const kernelOff = (pi: boolean, on: (id: PluginId) => boolean): PluginId | undefined =>
  (pi ? (['light_ai'] as const) : (['light_ai', 'harness_bridge'] as const)).find((id) => !on(id));

/** The values saving plug-in `id`'s switch writes: 「AI 对话」 turns harness_bridge on with light_ai for another kernel than Pi and off
 *  with it, and 编码会话 its one reading on with it (turning that reading off deletes what it recorded, so only its card, which asks
 *  first, does). */
export function pluginSaveChanges(id: PluginId, on: boolean, pi: boolean): Record<string, boolean> {
  const changes: Record<string, boolean> = { [pluginKey(id)]: on };
  if (id === 'light_ai' && (!on || !pi)) changes[pluginKey('harness_bridge')] = on;
  if (id === 'coding_sessions' && on) changes.agent_sessions = true;
  return changes;
}

/** `a|b` as「A 或 B」. */
export const eitherText = (item: string) =>
  item.split('|').map((p): string => i18next.t(`plugins:${p as PluginId}`)).reduce((a, b) => i18next.t('settings:feature.or', { a, b }));

/** 需要先开启 these `requires` items. */
export const prerequisiteReason = (unmet: readonly string[]) =>
  i18next.t('settings:feature.why.prerequisite', { names: unmet.map(eitherText).join(i18next.t('settings:listSep')) });

/** A plug-in's `requires` items none of whose `a|b` parts runs: agentd's `requires_unmet` (models/plugin_state.py). */
export const unmetRequires = (id: PluginId, plugins: PluginState): string[] =>
  (PLUGINS.find((p) => p.id === id)!.requires as readonly string[]).filter((item) => !item.split('|').some((p) => plugins[p as PluginId]));

/** Why a place cannot be used and the card that fixes it: the plug-in's own while it is off, else its first missing prerequisite's. */
export interface Blocked {
  reason: string;
  to: NavTarget;
  prerequisite: boolean;
}

function block(id: PluginId, on: boolean, plugins: PluginState): Blocked | undefined {
  if (!on) return { reason: offReason(id), to: switchRoute(id), prerequisite: false };
  const unmet = unmetRequires(id, plugins);
  return unmet.length > 0 ? { reason: prerequisiteReason(unmet), to: switchRoute(unmet[0]!.split('|')[0] as PluginId), prerequisite: true } : undefined;
}

/** What keeps a plug-in's place from use; undefined when it can be used. */
export const pluginBlock = (id: PluginId, plugins: PluginState): Blocked | undefined => block(id, openable(id, plugins), plugins);

/** What keeps a page from use: undefined while one of its plug-ins is usable, else a prerequisite of one that is on, else the first's switch. */
export function routeBlock(r: Pick<PageRoute, 'plugin' | 'pluginsAny'>, plugins: PluginState): Blocked | undefined {
  const ids = r.plugin ? [r.plugin] : (r.pluginsAny ?? []);
  const blocks = ids.map((p) => block(p, plugins[p], plugins));
  if (blocks.length === 0 || blocks.some((b) => !b)) return undefined;
  return blocks.find((b) => b!.prerequisite) ?? blocks[0];
}

/** The reason a page's menu entry carries while it cannot be used. */
export const routeOff = (r: Pick<PageRoute, 'plugin' | 'pluginsAny'>, plugins: PluginState): string | undefined => routeBlock(r, plugins)?.reason;
