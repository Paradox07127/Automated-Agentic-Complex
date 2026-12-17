import { useTranslation } from 'react-i18next';
import type { NavTarget, PageId } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { routeOff, switchRoute } from '../../../../shell/switches';
import type { PageRoute } from '../../../../shell/types';
import { WatchKey } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first. Copied from their route.ts, which the desktop panels must
 *  not import: the page registry reaches every page's agentd calls (npm run check:routes). */
export const PAGES: readonly (Pick<PageRoute, 'hotkey' | 'plugin' | 'pluginsAny'> & { id: Extract<PageId, 'chat' | 'tasks' | 'memory'>; icon: NonNullable<PageRoute['icon']> })[] = [
  { id: 'chat', icon: 'send', hotkey: '⌘2', pluginsAny: ['light_ai', 'harness_bridge'] },
  { id: 'tasks', icon: 'clock', hotkey: '⌘5', plugin: 'personal_agent' },
  { id: 'memory', icon: 'data', hotkey: '⌘3', pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'] },
];

/** A key's size: the three share the card's width as 打开主窗口 and her card do. */
const KEY = { width: 98, height: 70 };
/** The plate 6 px down-right of the face, as under the home page's keys. */
const SHIFT = [6, 6] as const;

/** 对话, 任务, 记忆 as the home page's keys. A page whose plug-in is off keeps its key, padlocked, and opens its switch;
 *  任务 with 每日简报 on instead opens today's runs there, unlocked, as on the home page. */
export function Keys({ go }: { go: (target: NavTarget) => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const plugins = usePlugins();
  const page = (r: (typeof PAGES)[number]) => {
    const closed = routeOff(r, plugins);
    const plugin = r.plugin ?? r.pluginsAny?.[0];
    const id = r.id;
    const today = id === 'tasks' && plugins.daily_brief;
    const onClick = !closed ? () => go({ page: id }) : today ? () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) : () => go(switchRoute(plugin!));
    return <WatchKey key={id} box={KEY} shift={SHIFT} contour icon={r.icon} title={t(`common:nav.${id}`)} hotkey={r.hotkey} dormant={today ? undefined : closed} onClick={onClick} />;
  };
  return (
    <div className={styles.keys} role="group" aria-label={t('console.keys')}>
      {PAGES.map(page)}
    </div>
  );
}
