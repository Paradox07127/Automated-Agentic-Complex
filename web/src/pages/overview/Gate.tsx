import { useEffect, useState } from 'react';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { navigate, navRoute } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { PowerState } from '../../ui/game';
import { OverviewPage } from './Page';
import { parseTodayParams } from './today';

/** The briefing route: with 每日简报 off a static shell stays on screen, greyed and inert, under a board that leads to its switch. */
export function OverviewGate() {
  const plugins = usePlugins();
  const on = plugins.daily_brief;
  // A jump elsewhere keeps this route on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });
  // A task or a new task asked of this route opens on the tasks page, 每日简报 on or off; a pending id only lands here (`focus=item-…`).
  const params = parseTodayParams(search);
  const focus = new URLSearchParams(search).get('focus') ?? '';
  const forward = focus.startsWith('item-') ? null : (params.open ?? params.sel);
  const { create } = params;
  // With 每日简报 off a pending id or the pending list goes where an open plug-in shows it.
  const intent = on ? null : focus.startsWith('item-') ? { kind: 'item' as const, id: focus.slice('item-'.length) } : focus === 'pending' ? { kind: 'pending' as const } : null;
  const away = intent && navRoute(resolveWorkRoute(plugins, intent));
  const { history } = useRouter();
  // Its wall would show under the new URL until that page loads.
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (away) {
      history.replace(away);
      setGone(true);
    } else if (forward || create) history.replace(navRoute({ page: 'tasks', sel: forward ?? undefined, create: create ?? undefined }));
  }, [away, forward, create, history]);

  if (on) return <OverviewPage />;
  if (away || gone) return <div data-page="overview" />;
  return (
    <PowerState state="off" mode="page" title="每日简报" reason="已在设置中关闭「每日简报」，将不汇总当日工作摘要与生成新的工作记录。" action={{ label: '前往开启', onClick: () => navigate({ page: 'settings', group: 'privacy', item: 'plugins.daily_brief' }) }}>
      <div data-page="overview" />
    </PowerState>
  );
}
