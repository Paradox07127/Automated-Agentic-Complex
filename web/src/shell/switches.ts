import i18next from '../i18n';
import type { NavTarget } from './nav';
import { pluginKey, type PluginId, type PluginState } from './plugins';
import type { PageRoute } from './types';

/** Why an entry is 已关闭 while its plug-in is off. harness_bridge has no switch of its own: picking another kernel than Pi turns it on. */
export const offReason = (id: PluginId) =>
  id === 'harness_bridge' ? i18next.t('shell:switches.harnessBridgeOff') : i18next.t('shell:switches.offReason', { name: i18next.t(`plugins:${id}`) });

/** The 设置 group holding each plug-in's switch. */
const SWITCH_GROUP: Record<PluginId, 'perm' | 'kernel'> = {
  light_ai: 'perm',
  voice: 'perm',
  harness_bridge: 'kernel',
  screen_awareness: 'perm',
  screen_reading: 'perm',
  daily_brief: 'perm',
  coding_sessions: 'perm',
  personal_agent: 'perm',
  computer_use: 'perm',
  external_access: 'perm',
  motion_generation: 'perm',
  motion_capture: 'perm',
  scene_studio: 'perm',
  card_game: 'perm',
  screen_live: 'perm',
};

/** The row of a plug-in's switch in 设置; for harness_bridge the kernel table, where picking another kernel than Pi turns it on. */
export const switchRoute = (id: PluginId): NavTarget => ({ page: 'settings', group: SWITCH_GROUP[id], item: id === 'harness_bridge' ? 'kernel' : pluginKey(id) });

/** The reason a page's menu entry carries while its plug-in is off. */
export function routeOff(r: Pick<PageRoute, 'plugin' | 'pluginsAny'>, plugins: PluginState): string | undefined {
  if (r.plugin && !plugins[r.plugin]) return offReason(r.plugin);
  if (r.pluginsAny && r.pluginsAny.length > 0 && !r.pluginsAny.some((p) => plugins[p])) return offReason(r.pluginsAny[0]!);
  return undefined;
}
