import type { NavTarget, PageId } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { pageRoutes, routeOff, switchRoute } from '../../../../shell/registry';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { WatchKey } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** The main window's pages the popover opens, most used first; 快速输入 goes second. */
const PAGES: readonly PageId[] = ['chat', 'tasks', 'memory'];

interface KeysProps {
  go: (target: NavTarget) => void;
  /** agentd does not answer: 快速输入 needs it. */
  offline: boolean;
  quickInput: () => void;
  quickBusy: boolean;
}

/** 对话, 快速输入, 任务, 记忆 as the home page's keys. A page whose plug-in is off keeps its key, dimmed, and opens its switch;
 *  任务 then opens today's runs on 每日简报, as on the home page. */
export function Keys({ go, offline, quickInput, quickBusy }: KeysProps) {
  const plugins = usePlugins();
  const box = { width: 72, height: 70 };
  const page = (id: PageId) => {
    const r = pageRoutes.find((p) => p.id === id);
    if (!r?.icon) return null;
    const closed = routeOff(r, plugins);
    const plugin = r.plugin ?? r.pluginsAny?.[0];
    const onClick = !closed ? () => go({ page: id }) : id === 'tasks' ? () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) : () => go(switchRoute(plugin!));
    return <WatchKey key={id} box={box} icon={r.icon} title={r.title} hotkey={r.hotkey} dormant={id === 'tasks' ? undefined : closed} onClick={onClick} />;
  };
  const [first, ...rest] = PAGES;
  return (
    <div className={styles.keys} role="group" aria-label="常用入口">
      {page(first!)}
      <WatchKey box={box} icon="bolt" title="快速输入" off={offline ? '未接入：无法连接后台服务' : quickBusy ? '正在打开' : undefined} onClick={quickInput} />
      {rest.map(page)}
    </div>
  );
}
