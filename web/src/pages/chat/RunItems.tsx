import { useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../bridge/agentd';
import { formatClock, formatMs, secToMs, type WireRunItem } from '../../domain';
import { Btn, ErrBar, Icon, Skel } from '../../ui';
import { ExpandRow } from '../../ui/game';
import { useRunItems } from './useChatData';
import styles from './RunItems.module.css';

const STATUS = ['started', 'in_progress', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
const isStatus = (s: string): s is (typeof STATUS)[number] => (STATUS as readonly string[]).includes(s);

function ToolReceipt({ call, result }: { call: WireRunItem; result?: WireRunItem }) {
  const { t } = useTranslation('chat');
  const outcome = result?.summary ?? call.summary;
  const status = /\bfailed\b/i.test(outcome ?? '') ? 'failed' : result?.status ?? call.status;
  const statusLabel = isStatus(status) ? t(`runItems.status.${status}`) : status;
  return (
    <ExpandRow label={t('runItems.receipt', { name: call.name ?? t('runItems.call'), status: statusLabel })} body={<dl className={styles.details}>
      <dt>{t('runItems.started')}</dt><dd>{formatClock(secToMs(call.created_at), { seconds: true })}</dd>
      {status !== 'started' && status !== 'in_progress' && <><dt>{t('runItems.duration')}</dt><dd>{formatMs(Math.max(0, secToMs(call.updated_at - call.created_at)))}</dd></>}
      {call.summary && <><dt>{t('runItems.request')}</dt><dd>{call.summary}</dd></>}
      {result?.summary && result.summary !== call.summary && <><dt>{t('runItems.result')}</dt><dd>{result.summary}</dd></>}
    </dl>}>
      <Icon name="tool" size={16} />
      <b>{call.name ?? t('runItems.call')}</b>
      <span className={styles.status} data-failed={status === 'failed' || undefined}>{statusLabel}</span>
    </ExpandRow>
  );
}

/** Read the persisted run items on demand. Only summaries published by the ledger are shown. */
export function RunItems({ runId, running = false }: { runId: string; running?: boolean }) {
  const { t } = useTranslation('chat');
  const q = useRunItems(runId, undefined, running);
  const calls = (q.data ?? []).filter((i) => i.kind === 'tool_call');
  const results = new Map((q.data ?? []).filter((i) => i.kind === 'tool_result' && i.parent_item_id).map((i) => [i.parent_item_id, i]));
  const missing = q.error instanceof AgentdCallError && q.error.status === 404;
  return (
    <section className={styles.root} aria-label={t('runItems.title')}>
      <header><h3>{t('runItems.title')}</h3>{calls.length > 0 && <span>{t('runItems.count', { count: calls.length })}</span>}</header>
      {q.isPending ? <Skel rows={2} /> : missing ? <p>{t('runItems.notKept')}</p> : q.isError ? (
        <ErrBar message={t('runItems.failed')} onRetry={() => void q.refetch()} />
      ) : calls.length === 0 ? <p>{t('runItems.none')}</p> : calls.map((call) => {
        const result = results.get(call.item_id);
        return <ToolReceipt key={call.item_id} call={call} {...(result ? { result } : {})} />;
      })}
      {calls.length > 0 && <Btn variant="text" size="sm" loading={q.isFetching} onClick={() => void q.refetch()}>{t('runItems.refresh')}</Btn>}
    </section>
  );
}
