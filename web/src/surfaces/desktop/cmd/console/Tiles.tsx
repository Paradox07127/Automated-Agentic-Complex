import { useTranslation } from 'react-i18next';
import { PAGES, type Page } from '../../../../../../protocol/ui-bridge/pages.mts';
import type { DesktopState } from '../../../../bridge';
import { hotkeyText } from '../../../../bridge/platformText';
import { pageTitle, type NavTarget } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { routeBlock } from '../../../../shell/switches';
import { WatchKey } from '../../../../ui/game';
import type { IconName } from '../../../../ui/Icon';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first. The desktop panels must not import a page's route.ts: the page
 *  registry reaches every page's agentd calls (npm run check:routes). */
const KEYS = ['chat', 'tasks', 'memory', 'features'] as const;

/** A key's size: the four share the card's width as 打开主窗口 and her card do. */
const KEY = { width: 72, height: 70 };
/** The plate 6 px down-right of the face, as under the home page's keys. */
const SHIFT = [6, 6] as const;

/** 对话, 任务, 记忆, 功能 as the home page's keys. A page that cannot be used keeps its key, padlocked, and opens the switch that fixes it. */
export function Keys({ go, hotkeys }: { go: (target: NavTarget) => void; hotkeys: DesktopState['hotkeys'] | undefined }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const plugins = usePlugins();
  const page = (id: (typeof KEYS)[number]) => {
    const r: Page<IconName> = PAGES[id];
    const closed = routeBlock(r, plugins), name = hotkeys?.[`hk_page_${id}`];
    return <WatchKey key={id} box={KEY} shift={SHIFT} icon={r.icon} title={pageTitle(id)} hotkey={name && hotkeyText(name)} dormant={closed?.reason} onClick={() => go(closed ? closed.to : { page: id })} />;
  };
  return (
    <div className={styles.keys} role="group" aria-label={t('console.keys')}>
      {KEYS.map(page)}
    </div>
  );
}
