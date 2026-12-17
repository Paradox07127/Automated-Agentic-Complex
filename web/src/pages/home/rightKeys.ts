import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../shell/plugins';
import type { IconName } from '../../ui';

/** What a key does in place, rather than open a page. */
export type ActId = 'search' | 'quickInput' | 'look' | 'stopSpeech';

/** The list's groups under a heading, top to bottom; the heading is `home:right.groups.<id>`. */
export const RIGHT_GROUPS = ['talk', 'record', 'character', 'settings', 'dev'] as const;
export type RightGroup = (typeof RIGHT_GROUPS)[number];

/** A key of the right-hand list. An action whose plug-in is off is off with its 已关闭 reason; a page key whose plug-in
 *  is off keeps its place with the 已关闭 mark and still opens the page. */
export interface RightSpec {
  id: string;
  icon: IconName;
  /** The tab's own name where it says enough by itself. */
  title: string;
  hotkey?: string;
  plugin?: PluginId;
  /** Only in 开发者模式; out of it the keys after move up. */
  dev?: true;
  /** None: over the groups, without a heading (搜索). */
  group?: RightGroup;
  act?: ActId;
  to?: NavTarget;
}

/** `title` read in the display language each time it is read. */
const named = (title: () => string, spec: Omit<RightSpec, 'title'>): RightSpec => ({
  ...spec,
  get title() {
    return title();
  },
});

/** Top to bottom, two a row, each group from a row of its own: 搜索, then 交流, 记录, 角色, 设置 and the developer views. */
export const RIGHT: readonly RightSpec[] = [
  named(() => i18next.t('common:actions.search'), { id: 'search', icon: 'search', hotkey: '⌘K', act: 'search' }),
  named(() => i18next.t('home:right.quickInput'), { id: 'quickInput', group: 'talk', icon: 'bolt', act: 'quickInput' }),
  named(() => i18next.t('plugins:screen_reading'), { id: 'look', group: 'talk', icon: 'look', plugin: 'screen_reading', act: 'look' }),
  named(() => i18next.t('home:right.stopSpeech'), { id: 'stopSpeech', group: 'talk', icon: 'stop', act: 'stopSpeech' }),
  named(() => i18next.t('home:right.her'), { id: 'her', group: 'record', icon: 'user', plugin: 'daily_brief', to: { page: 'overview', tab: 'char' } }),
  // 每日简报 has its 时间 tab only while 屏幕感知 is on (agentd's brief focus.enabled); the home page marks it off without it.
  named(() => i18next.t('home:right.time'), { id: 'time', group: 'record', icon: 'g-trace', plugin: 'daily_brief', to: { page: 'overview', tab: 'tm' } }),
  named(() => i18next.t('home:right.sched'), { id: 'sched', group: 'record', icon: 'clock', plugin: 'personal_agent', to: { page: 'tasks', tab: 'sched' } }),
  named(() => i18next.t('common:nav.profile'), { id: 'facts', group: 'record', icon: 'file', to: { page: 'memory', view: 'about' } }),
  named(() => i18next.t('common:nav.recap'), { id: 'activity', group: 'record', icon: 'history', plugin: 'screen_awareness', to: { page: 'memory', view: 'activity' } }),
  named(() => i18next.t('common:nav.appearance'), { id: 'outfit', group: 'character', icon: 'g-image', to: { page: 'character', pane: 'look' } }),
  named(() => i18next.t('common:nav.motions'), { id: 'motions', group: 'character', icon: 'play', to: { page: 'character', pane: 'motion' } }),
  named(() => i18next.t('common:nav.dance'), { id: 'mmd', group: 'character', icon: 'radio', to: { page: 'character', pane: 'mmd' } }),
  named(() => i18next.t('common:nav.features'), { id: 'perm', group: 'settings', icon: 'hand', hotkey: '⌘6', to: { page: 'features' } }),
  named(() => i18next.t('home:right.privacy'), { id: 'privacy', group: 'settings', icon: 'privacy', to: { page: 'settings', group: 'privacy' } }),
  named(() => i18next.t('common:nav.diagnostics'), { id: 'diag', group: 'dev', icon: 'd-overview', dev: true, to: { page: 'diag', tab: 'overview' } }),
  named(() => i18next.t('common:nav.chatTurns'), { id: 'turns', group: 'dev', icon: 'g-chat', dev: true, to: { page: 'diag', tab: 'turns' } }),
  named(() => i18next.t('common:nav.logs'), { id: 'logs', group: 'dev', icon: 'data', dev: true, to: { page: 'diag', tab: 'logs' } }),
  named(() => i18next.t('home:right.pipeline'), { id: 'pipeline', group: 'dev', icon: 'hub', dev: true, to: { page: 'memory', view: 'pipeline' } }),
];
