import { useTranslation } from 'react-i18next';
import { pageTitle, type NavTarget, type PageId } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { pluginBlock, routeBlock } from '../../../../shell/switches';
import type { PageRoute } from '../../../../shell/types';
import { WatchKey } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first. Copied from their route.ts, which the desktop panels must
 *  not import: the page registry reaches every page's agentd calls (npm run check:routes). */
export const PAGES: readonly (Pick<PageRoute, 'hotkey' | 'plugin' | 'pluginsAny'> & { id: Extract<PageId, 'chat' | 'tasks' | 'memory' | 'overview' | 'character' | 'settings'>; icon: NonNullable<PageRoute['icon']> })[] = [
  { id: 'chat', icon: 'send', hotkey: '⌘2', pluginsAny: ['light_ai', 'harness_bridge'] },
  { id: 'tasks', icon: 'clock', hotkey: '⌘5', pluginsAny: ['personal_agent', 'coding_sessions'] },
  { id: 'memory', icon: 'data', hotkey: '⌘3', pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'] },
  { id: 'overview', icon: 'sun', hotkey: '⌘1', plugin: 'daily_brief' },
  { id: 'character', icon: 'user', hotkey: '⌘4' },
  { id: 'settings', icon: 'settings', hotkey: '⌘,' },
];

/** A key's size: three to a row share the card's width as 打开主窗口 and her card do. */
const KEY = { width: 98, height: 70 };
/** The plate 6 px down-right of the face, as under the home page's keys. */
const SHIFT = [6, 6] as const;

/** 对话, 任务, 记忆, 每日简报, 角色 and 设置 as the home page's keys. A page that cannot be used keeps its key, padlocked, and opens the switch that fixes it;
 *  任务 with 每日简报 on instead opens today's runs there, unlocked, as on the home page. */
export function Keys({ go }: { go: (target: NavTarget) => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const plugins = usePlugins();
  const page = (r: (typeof PAGES)[number]) => {
    const closed = routeBlock(r, plugins);
    const id = r.id;
    const today = id === 'tasks' && !pluginBlock('daily_brief', plugins);
    const onClick = !closed ? () => go({ page: id }) : today ? () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) : () => go(closed.to);
    return <WatchKey key={id} box={KEY} shift={SHIFT} contour icon={r.icon} title={pageTitle({ id, title: '' })} hotkey={r.hotkey} dormant={today ? undefined : closed?.reason} onClick={onClick} />;
  };
  return (
    <div className={styles.keys} role="group" aria-label={t('console.keys')}>
      {PAGES.map(page)}
    </div>
  );
}
