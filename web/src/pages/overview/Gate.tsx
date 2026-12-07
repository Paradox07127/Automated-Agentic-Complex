import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { navigate, navRoute } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { PowerState } from '../../ui/game';
import { OverviewPage } from './Page';
import { parseTodayParams } from './today';

/** The briefing route: with 每日简报 off a static shell stays on screen, greyed and inert, under a board that leads to its switch. */
export function OverviewGate() {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const on = usePlugins().daily_brief;
  // A jump elsewhere keeps this route on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });
  // A task or a new task asked of this route opens on the tasks page, 每日简报 on or off; a pending id only lands here (`focus=item-…`).
  const params = parseTodayParams(search);
  const forward = (new URLSearchParams(search).get('focus') ?? '').startsWith('item-') ? null : (params.open ?? params.sel);
  const { create } = params;
  const { history } = useRouter();
  useEffect(() => {
    if (forward || create) history.replace(navRoute({ page: 'tasks', sel: forward ?? undefined, create: create ?? undefined }));
  }, [forward, create, history]);

  if (on) return <OverviewPage />;
  return (
    <PowerState state="off" mode="page" title={t('common:nav.dailyReport')} reason={t('page.gateOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group: 'privacy', item: 'plugins.daily_brief' }) }}>
      <div data-page="overview" />
    </PowerState>
  );
}
