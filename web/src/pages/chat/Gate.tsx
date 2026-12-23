import { useTranslation } from 'react-i18next';
import { PageReads } from '../../features/fix';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { PowerState } from '../../ui/game';
import { ChatPage } from './Page';

/** The chat route: with AI 对话 off a static shell stays on screen, greyed and inert, under a board that leads to its switch. */
export function ChatGate() {
  const { t } = useTranslation(['chat', 'common', 'plugins']);
  const plugins = usePlugins();
  if (plugins.light_ai) return <PageReads><ChatPage /></PageReads>;
  return (
    <PowerState state="off" mode="page" title={t('plugins:light_ai')} reason={t('gate.off')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'features', item: 'plugins.light_ai' }) }}>
      <div data-page="chat">
        <section aria-label={t('page.messages')} />
      </div>
    </PowerState>
  );
}
