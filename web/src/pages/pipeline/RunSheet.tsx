import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { get, seg } from '../../bridge/agentd';
import { readReasonText } from '../../domain/errorText';
import { formatClock, formatMs } from '../../domain';
import { secToMs } from '../../domain/units';
import { RawFold } from '../../features/trace';
import i18next from '../../i18n';
import { ErrBar, KV, SecHead, Sheet, Skel } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { BACKEND, runLamp, runState } from './labels';
import styles from './RunSheet.module.css';

/** GET /memory/runs/{id} (memory_service.py `get`); `detail` is null once redacted, `events` stay. */
interface WireRunDetail {
  run_id: string;
  backend: string;
  model: string;
  started_at: number;
  finished_at: number | null;
  state: string;
  prompt_version: string;
  redacted_reason: string | null;
  detail: {
    user_input: string;
    request: string;
    request_truncated: boolean;
    proposals: Array<{
      proposal: { operation: string; text?: string; evidence_quote?: string; target_quote?: string };
      receipt: { outcome?: string; fact_id?: string; error?: { code: string } };
    }>;
    output?: string | null;
  } | null;
  events: Array<{ seq: number; at: number; event: string } & Record<string, unknown>>;
}

/** The words for a known id, else undefined. */
const known = <K extends string>(ids: readonly K[], v: string, word: (k: K) => string): string | undefined => ((ids as readonly string[]).includes(v) ? word(v as K) : undefined);

/** Proposal operations (memory_service.py). */
const OPS = ['add', 'correct', 'forget'] as const;
/** Receipt outcomes (memory_service.py `_change`, memory_pipeline.py). */
const OUTCOMES = ['stored', 'candidate', 'corrected', 'forgotten', 'unchanged'] as const;
/** Why the detail was dropped (memory_service.py, integration.py `redact`). */
const REDACTED = ['expired', 'context_revoked', 'scope_revoked', 'context_changed', 'memory_changed'] as const;
const PURPOSES = ['memory_extract', 'conversation'] as const;

const runReasonCodes = (): Readonly<Record<string, string>> => ({
  unknown_memory_run: i18next.t('pipeline:sheet.code.unknown_memory_run'),
  no_memory: i18next.t('pipeline:sheet.code.no_memory'),
});

function rawOf(r: WireRunDetail): string {
  const parts = [`${i18next.t('pipeline:sheet.raw.receipts')}\n${r.events.map((e) => JSON.stringify(e)).join('\n')}`];
  if (r.detail?.output) parts.push(`${i18next.t('pipeline:sheet.raw.output')}\n${r.detail.output}`);
  if (r.detail?.request) parts.push(`${r.detail.request_truncated ? i18next.t('pipeline:sheet.raw.requestCut') : i18next.t('pipeline:sheet.raw.request')}\n${r.detail.request}`);
  return parts.join('\n\n');
}

/** The last reason code a failed or rejected run left in its events. */
const codeOf = (r: WireRunDetail) => [...r.events].reverse().find((e) => typeof e.reason === 'string' && e.reason)?.reason as string | undefined;

/** 生成记录：一批整理拿到了什么、提了什么、写进了什么。只在打开时读，关掉不留。 */
export function RunSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { t } = useTranslation(['pipeline', 'common']);
  const q = useQuery({
    queryKey: ['pipeline', 'run-sheet', id],
    queryFn: () => get<WireRunDetail>(`/memory/runs/${seg(id ?? '')}`),
    enabled: id != null,
    // The detail holds what the user said; nothing is kept after the sheet closes.
    gcTime: 0,
  });
  const r = q.data;
  const bad = r?.state === 'failed' || r?.state === 'rejected';
  const code = r && bad ? codeOf(r) : undefined;
  return (
    <Sheet open={id != null} title={t('sheet.title')} width={480} onClose={onClose}>
      {q.isError ? (
        <ErrBar message={readReasonText(q.error, runReasonCodes())} onRetry={() => void q.refetch()} />
      ) : !r ? (
        <Skel rows={5} />
      ) : (
        <div className={styles.sheet}>
          <KV
            items={[
              { key: t('col.purpose'), value: known(PURPOSES, r.prompt_version.replace(/-v\d+$/, ''), (k) => t(`sheet.purpose.${k}`)) ?? t('sheet.otherPurpose') },
              { key: t('sheet.kv.start'), value: <span className="num">{formatClock(secToMs(r.started_at), { seconds: true })}</span> },
              { key: t('col.result'), value: <StatusLamp {...runLamp(r.state)} /> },
              ...(r.finished_at != null ? [{ key: t('col.duration'), value: <span className="num">{formatMs(secToMs(r.finished_at - r.started_at))}</span> }] : []),
              { key: t('sheet.kv.engine'), value: <span title={r.backend}>{BACKEND[r.backend] ?? t('sheet.otherEngine')}</span> },
              { key: t('col.model'), value: r.model, mono: true },
              { key: t('sheet.kv.record'), value: r.run_id, mono: true },
            ]}
          />
          {bad && <ErrBar message={`${runState(r.state) ?? t('common:status.failed')}${code ? t('codeParen', { code }) : ''}`} />}
          {r.detail == null ? (
            <p className={styles.note}>{t('sheet.redacted', { why: known(REDACTED, r.redacted_reason ?? '', (k) => t(`sheet.redactedWhy.${k}`)) ?? t('sheet.redactedWhy.other') })}</p>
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
                        <span className={styles.caption}>{t('sheet.proposal', { no: i + 1, op: known(OPS, p.proposal.operation, (k) => t(`sheet.op.${k}`)) ?? t('sheet.op.other') })}</span>
                        <span className={styles.text}>{p.proposal.text || p.proposal.evidence_quote || '—'}</span>
                        {p.proposal.evidence_quote && p.proposal.evidence_quote !== p.proposal.text && <span className={styles.caption}>{t('sheet.evidence', { text: p.proposal.evidence_quote })}</span>}
                        <span className={styles.result} title={p.receipt.error?.code}>
                          {t('sheet.result', { result: p.receipt.error ? t('sheet.invalid') : (known(OUTCOMES, p.receipt.outcome ?? '', (k) => t(`sheet.outcome.${k}`)) ?? t('sheet.outcome.other')) })}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
          <RawFold summary={[r.detail?.request ? t('sheet.rawSummaryWithRequest', { count: r.events.length }) : t('sheet.rawSummary', { count: r.events.length })]} raw={rawOf(r)} rawLabel={t('sheet.rawLabel')} />
        </div>
      )}
    </Sheet>
  );
}
