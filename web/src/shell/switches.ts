import i18next from '../i18n';
import type { NavTarget } from './nav';
import { pluginKey, type PluginId, type PluginState } from './plugins';
import type { PageRoute } from './types';

/** The name of a plug-in's switch in 设置, for the 已关闭 reasons. */
export const switchName = (id: PluginId): string =>
  id === 'harness_bridge' ? i18next.t('shell:switches.harnessBridge') : i18next.t(`plugins:${id}`);

/** Why an entry is 已关闭 while its plug-in is off. */
export const offReason = (id: PluginId) => i18next.t('shell:switches.offReason', { name: switchName(id) });

/** The 设置 group holding each plug-in's switch. */
const SWITCH_GROUP: Record<PluginId, 'speak' | 'perm' | 'privacy' | 'kernel'> = {
  light_ai: 'kernel',
  voice: 'speak',
  harness_bridge: 'kernel',
  screen_awareness: 'privacy',
  screen_reading: 'privacy',
  daily_brief: 'privacy',
  coding_sessions: 'privacy',
  personal_agent: 'perm',
  computer_use: 'perm',
  external_access: 'perm',
  motion_generation: 'perm',
  motion_capture: 'perm',
};

/** The row of a plug-in's switch in 设置. */
export const switchRoute = (id: PluginId): NavTarget => ({ page: 'settings', group: SWITCH_GROUP[id], item: pluginKey(id) });

/** The reason a page's menu entry carries while its plug-in is off. */
export function routeOff(r: Pick<PageRoute, 'plugin' | 'pluginsAny'>, plugins: PluginState): string | undefined {
  if (r.plugin && !plugins[r.plugin]) return offReason(r.plugin);
  if (r.pluginsAny && r.pluginsAny.length > 0 && !r.pluginsAny.some((p) => plugins[p])) return offReason(r.pluginsAny[0]!);
  return undefined;
}
