import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, seg } from '../../bridge/agentd';
import { readReasonText } from '../../domain/errorText';
import { formatMs } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { secToMs } from '../../domain/units';
import { RawFold } from '../../features/trace';
import i18next from '../../i18n';
import { ErrBar, KV, SecHead, Sheet, Skel } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { isOne } from '../observe/data';
import { lastReason, purposeLabel, purposeOf, type WireRunDetail } from './data';
import { BACKEND, isBad, reasonText, runLamp, runState } from './labels';
import { useCopyRaw } from './ObsRecord';
import styles from './RunSheet.module.css';

/** Proposal operations (memory_service.py). */
const OPS = ['add', 'correct', 'forget'] as const;
/** Receipt outcomes (memory_service.py `_change`, memory_pipeline.py). */
const OUTCOMES = ['stored', 'candidate', 'corrected', 'forgotten', 'unchanged'] as const;
/** Why the detail was dropped (memory_service.py, integration.py `redact`). */
const REDACTED = ['expired', 'context_revoked', 'scope_revoked', 'context_changed', 'memory_changed', 'history_cleared'] as const;

const orOther = <T extends string>(ids: readonly T[], v: string | null | undefined): T | 'other' => (v != null && isOne(ids, v) ? v : 'other');

function rawOf(r: WireRunDetail): string {
  const parts = [`${i18next.t('pipeline:sheet.raw.receipts')}\n${r.events.map((e) => JSON.stringify(e)).join('\n')}`];
  if (r.detail?.output) parts.push(`${i18next.t('pipeline:sheet.raw.output')}\n${r.detail.output}`);
  if (r.detail?.request) parts.push(`${r.detail.request_truncated ? i18next.t('pipeline:sheet.raw.requestCut') : i18next.t('pipeline:sheet.raw.request')}\n${r.detail.request}`);
  return parts.join('\n\n');
}

export function RunSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { t } = useTranslation(['pipeline', 'common']);
  const copyRaw = useCopyRaw();
  const q = useQuery({
    queryKey: ['pipeline', 'run-sheet', id],
    queryFn: () => get<WireRunDetail>(`/memory/runs/${seg(id ?? '')}`),
    enabled: id != null,
    // The detail holds what the user said; nothing is kept after the sheet closes.
    gcTime: 0,
  });
  const r = q.data;
  const bad = r != null && isBad(r.state);
  const code = bad ? lastReason(r.events) : null;
  return (
    <Sheet open={id != null} title={t('sheet.title')} width={480} onClose={onClose}>
      {q.isError ? (
        <ErrBar message={readReasonText(q.error, { unknown_memory_run: t('sheet.code.unknown_memory_run'), no_memory: t('sheet.code.no_memory') })} onRetry={() => void q.refetch()} />
      ) : !r ? (
        <Skel rows={5} />
      ) : (
        <div className={styles.sheet}>
          <KV
            items={[
              { key: t('col.purpose'), value: purposeLabel(purposeOf(r.prompt_version)) },
              { key: t('sheet.kv.start'), value: <span className="num">{formatClock(secToMs(r.started_at), { seconds: true })}</span> },
              { key: t('col.result'), value: <StatusLamp {...runLamp(r.state)} /> },
              ...(r.finished_at != null ? [{ key: t('col.duration'), value: <span className="num">{formatMs(secToMs(r.finished_at - r.started_at))}</span> }] : []),
              { key: t('sheet.kv.engine'), value: <span title={r.backend}>{BACKEND[r.backend] ?? t('sheet.otherEngine')}</span> },
              { key: t('col.model'), value: r.model, mono: true },
              { key: t('sheet.kv.record'), value: r.run_id, mono: true },
            ]}
          />
          {bad && <ErrBar message={code ? t('stateWhy', { state: runState(r.state) ?? t('common:status.failed'), why: reasonText(code) }) : (runState(r.state) ?? t('common:status.failed'))} />}
          {r.detail == null ? (
            <p className={styles.note}>{t('sheet.redacted', { why: t(`sheet.redactedWhy.${orOther(REDACTED, r.redacted_reason)}`) })}</p>
          ) : (
            <>
              {r.detail.user_input && (
                <section className={styles.part}>
                  <SecHead title={t('sheet.userInput')} />
                  <p className={styles.quote}>{r.detail.user_input}</p>
                </section>
              )}
              <section className={styles.part}>
                <SecHead title={t('sheet.proposals')} count={r.detail.proposals.length} />
                {r.detail.proposals.length === 0 ? (
                  <p className={styles.note}>{t('sheet.noProposals')}</p>
                ) : (
                  <ol className={styles.list}>
                    {r.detail.proposals.map((p, i) => (
                      <li key={i} className={styles.item} data-bad={p.receipt.error ? '' : undefined}>
                        <span className={styles.caption}>{t('sheet.proposal', { no: i + 1, op: t(`sheet.op.${orOther(OPS, p.proposal.operation)}`) })}</span>
                        <span className={styles.text}>{p.proposal.text || p.proposal.evidence_quote || '—'}</span>
                        {p.proposal.evidence_quote && p.proposal.evidence_quote !== p.proposal.text && <span className={styles.caption}>{t('sheet.evidence', { text: p.proposal.evidence_quote })}</span>}
                        <span className={styles.result} title={p.receipt.error?.code}>
                          {t('sheet.result', { result: p.receipt.error ? t('sheet.invalid') : t(`sheet.outcome.${orOther(OUTCOMES, p.receipt.outcome)}`) })}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
          <RawFold summary={[r.detail?.request ? t('sheet.rawSummaryWithRequest', { count: r.events.length }) : t('sheet.rawSummary', { count: r.events.length })]} raw={rawOf(r)} rawLabel={t('sheet.rawLabel')} onCopy={copyRaw} />
        </div>
      )}
    </Sheet>
  );
}
