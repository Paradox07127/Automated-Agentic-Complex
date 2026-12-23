import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ObservationBriefsResponse } from '../../bridge/agentd-routes.generated';
import { secToMs } from '../../domain';
import { codeText } from '../../domain/errorText';
import { FixActions } from '../../features/fix';
import i18next, { intlLocale, tKey } from '../../i18n';
import { Btn, ErrBar } from '../../ui';
import { toast } from '../../shell/toast';
import { briefError, dateLabel, periodName } from './useBriefs';

const hasOwnWords = (code: string) => i18next.exists(`observe:health.error.${code}`);

export function BriefHealth({ attempts, onRetry }: { attempts: ObservationBriefsResponse['attempts'] | undefined;
  onRetry: (period: string, date: string) => Promise<unknown> }) {
  const { t } = useTranslation(['observe', 'common']);
  const [busy, setBusy] = useState<string | null>(null);
  const failed = attempts?.filter((a) => a.state === 'failed') ?? [];
  const retry = async (a: (typeof failed)[number]) => {
    setBusy(a.id);
    try { await onRetry(a.period,a.date); toast(t('health.retryRequested')); }
    catch (e) { toast(t('health.retryFailed', { reason: briefError(e) }), { severity: 'danger' }); }
    finally { setBusy(null); }
  };
  if (failed.length === 0) return null;
  return <div aria-label={t('health.label')} role="status">{failed.map((a) =>
    <ErrBar key={a.id} message={[`${periodName(a.period)} ${dateLabel(a.period, a.date)}`, t('health.failed'), t('health.attempts', { count: a.attempts }),
      a.error_code && (hasOwnWords(a.error_code) ? tKey(`observe:health.error.${a.error_code}`) : (codeText(a.error_code) ?? t('health.errorOther'))),
      a.retry_at != null ? t('health.retryAt', { time: new Date(secToMs(a.retry_at)).toLocaleString(intlLocale()) }) : t('health.retryStopped')].filter(Boolean).join(' │ ')}
      extra={<>{a.error_code && !hasOwnWords(a.error_code) && <FixActions code={a.error_code} />}
        <Btn size="sm" variant="text" disabled={busy != null} loading={busy === a.id} onClick={() => void retry(a)}>{t('health.retry')}</Btn></>} />)}</div>;
}
