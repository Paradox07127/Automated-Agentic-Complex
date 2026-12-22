import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ObservationBriefsResponse } from '../../bridge/agentd-routes.generated';
import { secToMs } from '../../domain';
import { FixActions } from '../../features/fix';
import { intlLocale } from '../../i18n';
import { Btn, ErrBar } from '../../ui';
import { toast } from '../../shell/toast';
import { briefError, dateLabel, NOT_WRITTEN, periodName } from './useBriefs';

const STATE = { completed: 'observe:health.state.completed', empty: 'observe:health.state.empty', queued: 'observe:health.state.queued',
  running: 'observe:health.state.running', failed: 'observe:health.state.failed', interrupted: 'observe:health.state.interrupted',
  cancelled: 'common:status.canceled', invalidated: 'observe:health.state.invalidated' } as const;
const ERRORS = ['invalid_brief_shape', 'invalid_brief_evidence', 'unsupported_brief_recurrence', 'usage_cap', 'timeout',
  'brief_sources_changed', 'invalid_semantic_json', 'semantic_repair_budget', 'semantic_output_limit'] as const;

/** Switches express intent; this readout shows only a production that ended without a report and its bounded retry state, and a
 *  daily that had no records to write from. */
export function BriefHealth({ attempts, onRetry }: { attempts: ObservationBriefsResponse['attempts'] | undefined;
  onRetry: (period: string, date: string) => Promise<unknown> }) {
  const { t } = useTranslation(['observe', 'common']);
  const [busy, setBusy] = useState<string | null>(null);
  const latest = ['daily','weekly'].flatMap((period) => attempts?.find((a) => a.period === period) ?? []);
  const retry = async (a: (typeof latest)[number]) => {
    setBusy(a.id);
    try { await onRetry(a.period,a.date); toast(t('health.retryRequested')); }
    catch (e) { toast(t('health.retryFailed', { reason: briefError(e) })); }
    finally { setBusy(null); }
  };
  const stateText = (state: string) => (Object.hasOwn(STATE, state) ? t(STATE[state as keyof typeof STATE]) : state);
  const known = (code: string) => (ERRORS as readonly string[]).includes(code);
  const errorText = (code: string) => (known(code) ? t(`health.error.${code as (typeof ERRORS)[number]}`) : t('health.errorOther'));
  const failed = latest.filter((a) => NOT_WRITTEN.includes(a.state));
  const empty = latest.find((a) => a.period === 'daily' && a.state === 'empty');
  if (failed.length === 0 && !empty) return null;
  return <div aria-label={t('health.label')} role="status">{empty && <ErrBar tone="warning" message={`${t('briefs.period.daily')} ${dateLabel('daily', empty.date)} │ ${t('health.empty')}`} />}
    {failed.map((a) => <div key={a.id} title={a.validation_path ? t('health.failedField', { path: a.validation_path }) : undefined}>
    <ErrBar message={[`${periodName(a.period)} ${dateLabel(a.period, a.date)}`, stateText(a.state), t('health.attempts', { count: a.attempts }),
      a.error_code && errorText(a.error_code),
      a.automatic_retry && a.retry_at != null ? t('health.retryAt', { time: new Date(secToMs(a.retry_at)).toLocaleString(intlLocale()) }) : a.can_retry ? t('health.retryStopped') : null].filter(Boolean).join(' │ ')}
      extra={<>{a.error_code && !known(a.error_code) && <FixActions code={a.error_code} ids={['copy_diagnostics']} />}
        {a.can_retry && <Btn size="sm" variant="text" disabled={busy != null} loading={busy === a.id} onClick={() => void retry(a)}>{t('health.retry')}</Btn>}</>} />
  </div>)}</div>;
}
