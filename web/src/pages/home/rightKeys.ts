import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { PluginState } from '../../shell/plugins';
import { pluginBlock, type Blocked } from '../../shell/switches';
import type { IconName } from '../../ui';
import { profileBlock } from '../memory/model';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

/** What a key does in place, rather than open a page. */
export type ActId = 'search' | 'quickInput' | 'look' | 'stopSpeech';

/** A key of the right-hand list. An action whose plug-in is off is off with its 已关闭 reason; a page key whose plug-in
 *  is off keeps its place with the 已关闭 mark and still opens the page. */
interface RightSpec {
  id: string;
  icon: IconName;
  /** The tab's own name where it says enough by itself. */
  title: string;
  hotkey?: string;
  plugin?: PluginId;
  /** Only in 开发者模式; out of it the keys after move up. */
  dev?: true;
  act?: ActId;
  to?: NavTarget;
}

/** What keeps a key's place from use: 档案 needs 「AI 对话」 itself, whichever kernel runs the chat; 时间 屏幕感知 too; another key
 *  its plug-in. */
export const rightBlock = (k: RightSpec, plugins: PluginState): Blocked | undefined =>
  k.id === 'facts'
    ? profileBlock(plugins)
    : k.id === 'time'
      ? (pluginBlock('daily_brief', plugins) ?? pluginBlock('screen_awareness', plugins))
      : k.plugin
        ? pluginBlock(k.plugin, plugins)
        : undefined;

/** `title` read in the display language each time it is read. */
const named = (title: () => string, spec: Omit<RightSpec, 'title'>): RightSpec => ({
  ...spec,
  get title() {
    return title();
  },
});

/** Top to bottom, two a row: the actions, the sub-views used most, settings, then the developer views. */
export const RIGHT: readonly RightSpec[] = [
  named(() => i18next.t('common:actions.search'), { id: 'search', icon: 'search', hotkey: '⌘K', act: 'search' }),
  named(() => i18next.t('home:right.quickInput'), { id: 'quickInput', icon: 'bolt', act: 'quickInput' }),
  named(() => i18next.t('plugins:screen_reading'), { id: 'look', icon: 'look', plugin: 'screen_reading', act: 'look' }),
  named(() => i18next.t('home:right.stopSpeech'), { id: 'stopSpeech', icon: 'stop', plugin: 'voice', act: 'stopSpeech' }),
  named(() => i18next.t('home:right.sched'), { id: 'sched', icon: 'clock', plugin: 'personal_agent', to: { page: 'tasks', tab: 'sched' } }),
  named(() => i18next.t('common:nav.profile'), { id: 'facts', icon: 'file', to: { page: 'memory', view: 'about' } }),
  named(() => i18next.t('common:nav.recap'), { id: 'activity', icon: 'history', plugin: 'screen_awareness', to: { page: 'memory', view: 'activity' } }),
  named(() => i18next.t('common:nav.appearance'), { id: 'outfit', icon: 'g-image', to: { page: 'character', pane: 'look' } }),
  named(() => i18next.t('common:nav.motions'), { id: 'motions', icon: 'play', to: { page: 'character', pane: 'motion' } }),
  named(() => i18next.t('plugins:motion_generation'), { id: 'generate', icon: 'bolt', plugin: 'motion_generation', to: { page: 'character', pane: 'motion', view: 'generate' } }),
  named(() => i18next.t('common:nav.dance'), { id: 'mmd', icon: 'radio', plugin: 'dance', to: { page: 'character', pane: 'mmd' } }),
  named(() => i18next.t('home:right.her'), { id: 'her', icon: 'user', plugin: 'daily_brief', to: { page: 'overview', tab: 'char' } }),
  // 每日简报 has its 时间 tab only while 屏幕感知 is on (agentd's brief focus.enabled); rightBlock marks it off without it.
  named(() => i18next.t('home:right.time'), { id: 'time', icon: 'g-trace', plugin: 'daily_brief', to: { page: 'overview', tab: 'tm' } }),
  named(() => i18next.t('common:nav.features'), { id: 'features', icon: 'hand', hotkey: '⌘6', to: { page: 'features' } }),
  named(() => i18next.t('home:right.privacy'), { id: 'privacy', icon: 'privacy', to: { page: 'settings', group: 'privacy' } }),
  named(() => i18next.t('common:nav.diagnostics'), { id: 'diag', icon: 'd-overview', dev: true, to: { page: 'diag', tab: 'overview' } }),
  named(() => i18next.t('common:nav.chatTurns'), { id: 'turns', icon: 'g-chat', dev: true, to: { page: 'diag', tab: 'turns' } }),
  named(() => i18next.t('common:nav.logs'), { id: 'logs', icon: 'data', dev: true, to: { page: 'diag', tab: 'logs' } }),
  named(() => i18next.t('home:right.pipeline'), { id: 'pipeline', icon: 'hub', dev: true, to: { page: 'memory', view: 'pipeline' } }),
];
