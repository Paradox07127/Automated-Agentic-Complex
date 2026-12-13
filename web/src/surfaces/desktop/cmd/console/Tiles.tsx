import { useTranslation } from 'react-i18next';
import type { NavTarget, PageId } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { routeOff, switchRoute } from '../../../../shell/switches';
import type { PageRoute } from '../../../../shell/types';
import { WatchKey } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first; 快速输入 goes second. Copied from their route.ts, which the
 *  desktop panels must not import: the page registry reaches every page's agentd calls (npm run check:routes). */
export const PAGES: readonly (Pick<PageRoute, 'hotkey' | 'plugin' | 'pluginsAny'> & { id: Extract<PageId, 'chat' | 'tasks' | 'memory'>; icon: NonNullable<PageRoute['icon']> })[] = [
  { id: 'chat', icon: 'send', hotkey: '⌘2', pluginsAny: ['light_ai', 'harness_bridge'] },
  { id: 'tasks', icon: 'clock', plugin: 'personal_agent' },
  { id: 'memory', icon: 'data', hotkey: '⌘3', pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'] },
];

interface KeysProps {
  go: (target: NavTarget) => void;
  /** agentd does not answer: 快速输入 needs it. */
  offline: boolean;
  quickInput: () => void;
  quickBusy: boolean;
}

/** 对话, 快速输入, 任务, 记忆 as the home page's keys. A page whose plug-in is off keeps its key, padlocked, and opens its switch;
 *  任务 with 每日简报 on instead opens today's runs there, unlocked, as on the home page. */
export function Keys({ go, offline, quickInput, quickBusy }: KeysProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const plugins = usePlugins();
  const box = { width: 72, height: 70 };
  const page = (r: (typeof PAGES)[number]) => {
    const closed = routeOff(r, plugins);
    const plugin = r.plugin ?? r.pluginsAny?.[0];
    const id = r.id;
    const today = id === 'tasks' && plugins.daily_brief;
    const onClick = !closed ? () => go({ page: id }) : today ? () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) : () => go(switchRoute(plugin!));
    return <WatchKey key={id} box={box} icon={r.icon} title={t(`common:nav.${id}`)} hotkey={r.hotkey} dormant={today ? undefined : closed} onClick={onClick} />;
  };
  const [first, ...rest] = PAGES;
  return (
    <div className={styles.keys} role="group" aria-label={t('console.keys')}>
      {page(first!)}
      <WatchKey box={box} icon="bolt" title={t('shared.quickInput')} off={offline ? t('agentd.offline') : quickBusy ? t('console.opening') : undefined} onClick={quickInput} />
      {rest.map(page)}
    </div>
  );
}
