// 和角色打牌: the game of twenty-one at a table (agentd /play/blackjack). Leaving the page keeps the game; 结束这一局 ends it.
import { useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../bridge/agentd';
import { failureText } from '../../domain/errorText';
import { ErrBar } from '../../ui';
import { Table } from './Table';
import { usePlayTable } from './usePlayTable';

export function PlayPage() {
  const { t } = useTranslation('play');
  const { q, busy, press, leave } = usePlayTable();
  const failed = q.isError && !q.data;
  const reason = q.error instanceof AgentdCallError ? failureText(q.error).text : String(q.error);
  return (
    <Table
      game={q.data?.game ?? null}
      busy={busy}
      pending={!q.data}
      bar={failed && <ErrBar message={t('error.read', { reason })} onRetry={() => void q.refetch()} />}
      onPress={press}
      onLeave={leave}
    />
  );
}
