import { useTranslation } from 'react-i18next';
import { PageReads } from '../../features/fix';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { routeBlock } from '../../shell/switches';
import { PowerState } from '../../ui/game';
import { TasksPage } from './Page';
import { route } from './route';

/** The tasks route, open for 派发任务和定时任务 or 智能体会话: with neither usable a static shell stays on screen, greyed and inert, under a board that leads to the switch. */
export function TasksGate() {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const off = routeBlock(route, usePlugins());
  if (!off) return <PageReads><TasksPage /></PageReads>;
  return (
    <PowerState state="off" mode="page" title={t('plugins:personal_agent')} reason={off.prerequisite ? off.reason : t('gate.reason', { agent: t('plugins:personal_agent'), code: t('plugins:coding_sessions') })} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate(off.to) }}>
      <div data-page="tasks" />
    </PowerState>
  );
}
