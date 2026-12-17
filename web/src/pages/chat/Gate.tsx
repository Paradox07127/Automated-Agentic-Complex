import { useTranslation } from 'react-i18next';
import { useDemo } from '../../shell/demo';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { PowerState } from '../../ui/game';
import { ChatPage } from './Page';

/** The chat route: with AI 对话 off a static shell stays on screen, greyed and inert, under a board that leads to its switch. */
export function ChatGate() {
  const { t } = useTranslation(['chat', 'common', 'plugins']);
  const { demo } = useDemo();
  const plugins = usePlugins();
  const on = chatRuns(plugins) && demo !== 'ai-off';
  if (on) return <ChatPage />;
  return (
    <PowerState state="off" mode="page" title={t('plugins:light_ai')} reason={t('gate.off')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group: 'perm', item: 'plugins.light_ai' }) }}>
      <div data-page="chat">
        <section aria-label={t('page.messages')} />
      </div>
    </PowerState>
  );
}
