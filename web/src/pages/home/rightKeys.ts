import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { PluginState } from '../../shell/plugins';
import { pluginBlock, type Blocked } from '../../shell/switches';
import type { IconName } from '../../ui';
import { profileBlock } from '../memory/model';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

/** What a key does in place, rather than open a page. */
export type ActId = 'search' | 'quiet' | 'look' | 'stopSpeech' | 'live' | 'cards';

/** A key of the right-hand list, or a place only ⌘K opens. */
interface RightSpec {
  id: string;
  icon: IconName;
  /** The tab's own name where it says enough by itself. */
  title: string;
  /** Its hot key's row. */
  hotkey?: string;
  plugin?: PluginId;
  /** Only in 开发者模式; out of it the keys after move up. */
  dev?: true;
  act?: ActId;
  to?: NavTarget;
}

/** What keeps a key's place from use: 档案 needs 「AI 对话」 itself, whichever kernel runs the chat; another key its plug-in. */
export const rightBlock = (k: RightSpec, plugins: PluginState): Blocked | undefined =>
  k.id === 'facts'
    ? profileBlock(plugins)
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

/** Top to bottom, two a row: what is always there, then each feature that is on; a key whose plug-in is off is not in the list. */
export const RIGHT: readonly RightSpec[] = [
  named(() => i18next.t('common:actions.search'), { id: 'search', icon: 'search', hotkey: 'hk_cmdk', act: 'search' }),
  named(() => i18next.t('common:nav.tasks'), { id: 'tasks', icon: 'g-task', hotkey: 'hk_page_tasks', to: { page: 'tasks' } }),
  // Its name while 免打扰 is on is 结束免打扰, and 协作's while it runs 结束协作 (Page.tsx).
  named(() => i18next.t('surfaces:ring.quiet'), { id: 'quiet', icon: 'moon', act: 'quiet' }),
  named(() => i18next.t('common:nav.appearance'), { id: 'outfit', icon: 'outfit', to: { page: 'character', pane: 'look' } }),
  named(() => i18next.t('common:nav.motions'), { id: 'motions', icon: 'motions', to: { page: 'character', pane: 'motion' } }),
  named(() => i18next.t('common:nav.voice'), { id: 'voice', icon: 'voice', plugin: 'voice', to: { page: 'character', pane: 'voice' } }),
  named(() => i18next.t('home:right.stopSpeech'), { id: 'stopSpeech', icon: 'stop', plugin: 'voice', act: 'stopSpeech' }),
  named(() => i18next.t('common:nav.dance'), { id: 'mmd', icon: 'dance', plugin: 'dance', to: { page: 'character', pane: 'mmd' } }),
  named(() => i18next.t('home:right.sched'), { id: 'sched', icon: 'timer', plugin: 'light_ai', to: { page: 'tasks', tab: 'sched' } }),
  named(() => i18next.t('common:nav.recap'), { id: 'activity', icon: 'history', plugin: 'screen_awareness', to: { page: 'memory', view: 'activity' } }),
  named(() => i18next.t('plugins:screen_reading'), { id: 'look', icon: 'read', plugin: 'screen_reading', act: 'look' }),
  named(() => i18next.t('surfaces:ring.collaborate'), { id: 'live', icon: 'together', plugin: 'screen_live', act: 'live' }),
  named(() => i18next.t('surfaces:ring.goPlay'), { id: 'cards', icon: 'cards', plugin: 'card_game', act: 'cards' }),
  named(() => i18next.t('common:nav.diagnostics'), { id: 'diag', icon: 'd-overview', dev: true, to: { page: 'diag', tab: 'overview' } }),
];

/** The places inside pages that have no key: ⌘K alone opens them. */
export const INNER: readonly RightSpec[] = [
  named(() => i18next.t('common:nav.profile'), { id: 'facts', icon: 'g-memory', to: { page: 'memory', view: 'about' } }),
  named(() => i18next.t('plugins:coding_sessions'), { id: 'sessions', icon: 'terminal', plugin: 'coding_sessions', to: { page: 'tasks', tab: 'sessions' } }),
  named(() => i18next.t('plugins:motion_generation'), { id: 'generate', icon: 'motion-new', plugin: 'motion_generation', to: { page: 'character', pane: 'generate' } }),
  named(() => i18next.t('surfaces:ring.goMocap'), { id: 'mocap', icon: 'mocap', plugin: 'motion_capture', to: { page: 'character', pane: 'mocap' } }),
  named(() => i18next.t('home:right.her'), { id: 'her', icon: 'character', to: { page: 'overview', tab: 'char' } }),
  // The page fills its 应用 tab only while 屏幕感知 is on (agentd's brief focus.enabled).
  named(() => i18next.t('home:right.time'), { id: 'time', icon: 'g-trace', plugin: 'screen_awareness', to: { page: 'overview', tab: 'tm' } }),
  named(() => i18next.t('home:right.privacy'), { id: 'privacy', icon: 'shield', to: { page: 'settings', group: 'privacy' } }),
  named(() => i18next.t('common:nav.chatTurns'), { id: 'turns', icon: 'g-chat', dev: true, to: { page: 'diag', tab: 'turns' } }),
  named(() => i18next.t('common:nav.logs'), { id: 'logs', icon: 'data', dev: true, to: { page: 'diag', tab: 'logs' } }),
];
