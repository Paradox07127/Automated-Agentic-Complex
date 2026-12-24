import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { routeBlock } from '../../shell/switches';
import { PowerState } from '../../ui/game';
import { TasksPage } from './Page';
import { route } from './route';

/** The tasks route, open for AI 对话 or 智能体会话: with neither on a static shell stays on screen, greyed and inert, under a board that leads to the switch. */
export function TasksGate() {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const off = routeBlock(route, usePlugins());
  if (!off) return <TasksPage />;
  return (
    <PowerState state="off" mode="page" title={t('plugins:light_ai')} reason={t('gate.reason', { chat: t('plugins:light_ai'), code: t('plugins:coding_sessions') })} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate(off.to) }}>
      <div data-page="tasks" />
    </PowerState>
  );
}
