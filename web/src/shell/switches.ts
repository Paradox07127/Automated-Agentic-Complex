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

/** Whether a plug-in's place can be used: 对话 runs on light_ai or, for another kernel, harness_bridge. */
export const openable = (id: PluginId, plugins: PluginState): boolean => plugins[id] || (id === 'light_ai' && plugins.harness_bridge);

/** The reason a page's menu entry carries while its plug-in is off. */
export function routeOff(r: Pick<PageRoute, 'plugin' | 'pluginsAny'>, plugins: PluginState): string | undefined {
  if (r.plugin && !plugins[r.plugin]) return offReason(r.plugin);
  if (r.pluginsAny && r.pluginsAny.length > 0 && !r.pluginsAny.some((p) => plugins[p])) return offReason(r.pluginsAny[0]!);
  return undefined;
}
