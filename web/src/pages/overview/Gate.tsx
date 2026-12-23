import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouterState } from '@tanstack/react-router';
import { getBridge } from '../../bridge';
import { useRoster } from '../../data/roster';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { routeBlock } from '../../shell/switches';
import { PowerState } from '../../ui/game';
import { OverviewPage } from './Page';
import { route } from './route';

export function OverviewGate() {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const plugins = usePlugins();
  const off = routeBlock(route, plugins);
  const name = useRoster(!!off && getBridge().capabilities.avatar).data?.find((c) => c.active)?.name;
  // A jump elsewhere keeps this route on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });

  if (!off) return <OverviewPage path={path} search={search} />;
  const reason = name ? t('page.gateOff', { name }) : t('page.gateOffNoName');
  return (
    <PowerState state="off" mode="page" title={t('common:nav.dailyReport')} reason={reason} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate(off.to) }}>
      <div data-page="overview" />
    </PowerState>
  );
}
