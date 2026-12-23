import { useTranslation } from 'react-i18next';
import { PAGES } from '../../../../../../protocol/ui-bridge/pages.mts';
import { pageTitle, type NavTarget } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { pluginBlock, routeBlock } from '../../../../shell/switches';
import { WatchKey } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first. The desktop panels must not import a page's route.ts: the page
 *  registry reaches every page's agentd calls (npm run check:routes). */
const KEYS = ['chat', 'tasks', 'memory'] as const;

/** A key's size: the three share the card's width as 打开主窗口 and her card do. */
const KEY = { width: 98, height: 70 };
/** The plate 6 px down-right of the face, as under the home page's keys. */
const SHIFT = [6, 6] as const;

/** 对话, 任务, 记忆 as the home page's keys. A page that cannot be used keeps its key, padlocked, and opens the switch that fixes it;
 *  任务 with 每日简报 on instead opens today's runs there, unlocked, as on the home page. */
export function Keys({ go }: { go: (target: NavTarget) => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const plugins = usePlugins();
  const page = (id: (typeof KEYS)[number]) => {
    const r = PAGES[id];
    const closed = routeBlock(r, plugins);
    const today = id === 'tasks' && !pluginBlock('daily_brief', plugins);
    const onClick = !closed ? () => go({ page: id }) : today ? () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) : () => go(closed.to);
    return <WatchKey key={id} box={KEY} shift={SHIFT} icon={r.icon} title={pageTitle(id)} hotkey={r.hotkey} dormant={today ? undefined : closed?.reason} onClick={onClick} />;
  };
  return (
    <div className={styles.keys} role="group" aria-label={t('console.keys')}>
      {KEYS.map(page)}
    </div>
  );
}
