import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { get, seg } from '../../bridge/agentd';
import { readReasonText } from '../../domain/errorText';
import { fromObservationDetail, type ObservationDetail, type WireObservationDetail } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { RawFold } from '../../features/trace';
import i18next from '../../i18n';
import { useToast } from '../../shell/toast';
import { ErrBar, KV, Skel } from '../../ui';
import { modeLabel, obsReason } from './labels';

/** agentd serves details only for these request ids (server.py `/diag/observations/<12 hex>`). */
export const OBS_ID = /^[0-9a-f]{12}$/;

const STATUSES = ['pending', 'ready', 'declined', 'failed', 'expired', 'cancelled', 'unavailable'] as const;
const statusOf = (s: string) => ((STATUSES as readonly string[]).includes(s) ? i18next.t(`pipeline:obsRecord.status.${s as (typeof STATUSES)[number]}`) : s);

const reasonOf = (e: unknown): string => readReasonText(e, {
  observation_not_found: i18next.t('pipeline:obsRecord.code.observation_not_found'),
  observation_unavailable: i18next.t('pipeline:obsRecord.code.observation_unavailable'),
});

function summaryOf(d: ObservationDetail): string[] {
  const head = [modeLabel(d.mode) ?? d.mode, statusOf(d.status), d.app].filter(Boolean).join(' │ ');
  const use = d.usedInLastTurn == null ? 'Unknown' : d.usedInLastTurn ? 'Used' : 'Unused';
  const ctx = d.current ? i18next.t(`pipeline:obsRecord.ctx.usable${use}`) : i18next.t(`pipeline:obsRecord.ctx.unusable${use}`);
  const desc = d.description != null ? i18next.t('pipeline:obsRecord.desc.vision') : d.status === 'pending' ? i18next.t('pipeline:obsRecord.desc.pending') : i18next.t('pipeline:obsRecord.desc.none');
  return [head, ctx, desc];
}

const at = (ms: number | null, none: string) => (ms == null ? none : <span className="num">{formatClock(ms, { seconds: true })}</span>);

/** A raw fold's copy: the text to the clipboard and a toast either way. */
export function useCopyRaw() {
  const { t } = useTranslation('pipeline');
  const toast = useToast();
  return (text: string) => {
    getBridge()
      .clipboard.writeText(text)
      .then(() => toast(t('raw.copied')))
      .catch(() => toast(t('raw.copyFailed'), { severity: 'danger' }));
  };
}

/** 一条观察请求的详情（GET /diag/observations/{id}）：摘要、字段、视觉模型的描述折叠。展开时才读，收起不留。 */
export function ObsRecord({ id }: { id: string }) {
  const { t } = useTranslation('pipeline');
  const copyRaw = useCopyRaw();
  const q = useQuery({
    queryKey: ['pipeline', 'observation', id],
    queryFn: async () => fromObservationDetail(await get<WireObservationDetail>(`/diag/observations/${seg(id)}`)),
    // A policy change drops the description agentd holds; never reopen on a cached copy.
    gcTime: 0,
  });
  const d = q.data;
  if (q.isError) return <ErrBar message={reasonOf(q.error)} onRetry={() => void q.refetch()} />;
  if (!d) return <Skel rows={3} />;
  return (
    <RawFold summary={summaryOf(d)} {...(d.description != null ? { raw: `${d.description}${d.truncated ? `\n${t('obsRecord.truncated')}` : ''}` } : {})} rawLabel={t('obsRecord.rawLabel')} onCopy={copyRaw}>
      <KV
        items={[
          { key: t('obsRecord.kv.source'), value: d.app ?? t('obsRecord.hidden') },
          { key: t('obsRecord.kv.requestedAt'), value: at(d.requestedAt, '—') },
          { key: t('obsRecord.kv.observedAt'), value: at(d.observedAt, t('obsRecord.noResult')) },
          ...(d.reason ? [{ key: t('obsRecord.kv.reason'), value: obsReason(d.reason) ?? t('obs.otherReason') }] : []),
          { key: t('obsRecord.kv.request'), value: d.id, mono: true },
        ]}
      />
    </RawFold>
  );
}
