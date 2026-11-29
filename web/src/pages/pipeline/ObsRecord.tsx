import { useQuery } from '@tanstack/react-query';
import { get, seg } from '../../bridge/agentd';
import { readReasonText } from '../../domain/errorText';
import { formatClock, fromObservationDetail, type ObservationDetail, type WireObservationDetail } from '../../domain';
import { RawFold } from '../../features/trace';
import { ErrBar, KV, Skel } from '../../ui';
import { MODE, OBS_REASON } from './labels';

/** agentd serves details only for these request ids (server.py `/diag/observations/<12 hex>`). */
export const OBS_ID = /^[0-9a-f]{12}$/;

const STATUS: Readonly<Record<string, string>> = {
  pending: '观察中',
  ready: '已获取',
  declined: '已拦截',
  failed: '失败',
  expired: '超时',
  cancelled: '已取消',
  unavailable: '不可用',
};

const OBS_REASON_CODES: Readonly<Record<string, string>> = {
  observation_not_found: '该观察记录已从后台内存中清除',
  observation_unavailable: '后台服务未开启观察功能',
};

const reasonOf = (e: unknown): string => readReasonText(e, OBS_REASON_CODES);

function summaryOf(d: ObservationDetail): string[] {
  const head = [MODE[d.mode] ?? d.mode, STATUS[d.status] ?? d.status, d.app].filter(Boolean).join(' │ ');
  const used = d.usedInLastTurn == null ? '' : d.usedInLastTurn ? '，已用于最近一轮对话' : '，未用于最近一轮对话';
  const ctx = `${d.current ? '读取时可用于当前上下文' : '读取时不可用于当前上下文'}${used}`;
  const desc = d.description != null ? '以下为视觉模型生成的文本描述，原始截图不保存在此处' : d.status === 'pending' ? '正在观察中，尚无结果' : '无可用视觉描述';
  return [head, ctx, desc];
}

const at = (ms: number | null, none: string) => (ms == null ? none : <span className="num">{formatClock(ms, { seconds: true })}</span>);

/** 一条观察请求的详情（GET /diag/observations/{id}）：摘要、字段、视觉模型的描述折叠。展开时才读，收起不留。 */
export function ObsRecord({ id }: { id: string }) {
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
    <RawFold summary={summaryOf(d)} {...(d.description != null ? { raw: `${d.description}${d.truncated ? '\n…（只保留前 4000 字）' : ''}` } : {})} rawLabel="视觉描述">
      <KV
        items={[
          { key: '来源', value: d.app ?? '已遮蔽或不可见' },
          { key: '请求时间', value: at(d.requestedAt, '—') },
          { key: '观察时间', value: at(d.observedAt, '无结果') },
          ...(d.reason ? [{ key: '原因', value: OBS_REASON[d.reason] ?? '其他原因' }] : []),
          { key: '请求', value: d.id, mono: true },
        ]}
      />
    </RawFold>
  );
}
