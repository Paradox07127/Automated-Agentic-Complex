import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { PowerState } from '../../ui/game';
import { PlayPage } from './Page';
import { Table } from './Table';

const idle = () => {};

/** The play route: with 和角色打牌 off the empty table stays on screen, greyed and inert, under a board that leads to its switch. */
export function PlayGate() {
  const { t } = useTranslation(['play', 'common', 'plugins']);
  if (usePlugins().card_game) return <PlayPage />;
  return (
    <PowerState state="off" mode="page" title={t('plugins:card_game')} reason={t('gate.reason')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group: 'perm', item: 'plugins.card_game' }) }}>
      <Table game={null} onPress={idle} onLeave={idle} />
    </PowerState>
  );
}
