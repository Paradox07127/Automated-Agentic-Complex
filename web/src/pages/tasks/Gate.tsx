import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { PowerState } from '../../ui/game';
import { TasksPage } from './Page';

/** The tasks route: with 派发任务和定时任务 off a static shell stays on screen, greyed and inert, under a board that leads to its switch. */
export function TasksGate() {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  if (usePlugins().personal_agent) return <TasksPage />;
  return (
    <PowerState state="off" mode="page" title={t('plugins:personal_agent')} reason={t('gate.reason')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group: 'perm', item: 'plugins.personal_agent' }) }}>
      <div data-page="tasks" />
    </PowerState>
  );
}
