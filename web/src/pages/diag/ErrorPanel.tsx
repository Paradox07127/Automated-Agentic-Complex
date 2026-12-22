// 诊断 › 总览 › 错误: the shell's error.jsonl and agentd's agentd-error.jsonl (`logs.errors`), one row per component and code
// with its total, last time and last message, newest first; a row opens its records, a record with a turn jumps to 对话轮次.
import { memo, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { ErrorRecordRow } from '../../bridge/logs';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, Region, SecHead } from '../../ui';
import type { NavTarget } from '../overview/nav';
import s from './ErrorPanel.module.css';

interface Group {
  key: string;
  total: number;
  /** Newest first; the first is the group's last. */
  records: ErrorRecordRow[];
}

function groupsOf(records: ErrorRecordRow[]): Group[] {
  const by = new Map<string, Group>();
  for (const r of [...records].sort((a, b) => b.at - a.at)) {
    const key = `${r.component} │ ${r.code}`;
    const g = by.get(key);
    if (g) {
      g.total += r.count;
      g.records.push(r);
    } else by.set(key, { key, total: r.count, records: [r] });
  }
  return [...by.values()];
}

/** The time alone today, with its date on another day. */
function when(at: number, now: number): string {
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString() ? formatClock(at) : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClock(at)}`;
}

export const ErrorPanel = memo(function ErrorPanel({ now, go }: { now: number; go: (to: NavTarget) => void }) {
  const { t } = useTranslation('diag');
  const q = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors() });
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => q.data && groupsOf(q.data.records), [q.data]);
  const toggle = (key: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (!n.delete(key)) n.add(key);
      return n;
    });
  return (
    <>
      <SecHead title={t('errors.title')} count={groups?.length} micro="ERROR RECORD" />
      <Region q={{ status: q.status, data: groups, error: q.error, isFetching: q.isFetching, dataUpdatedAt: q.dataUpdatedAt, refetch: q.refetch }} what={t('errors.what')} reserve={{ rows: 3 }} empty={{ text: t('errors.none') }}>
        {(list) => (
          <ul className={s.list} aria-label={t('errors.title')}>
            {list.map(({ key, total, records }) => {
              const last = records[0]!;
              return (
                <li key={key} className={s.group}>
                  <button type="button" className={s.head} aria-expanded={open.has(key)} onClick={() => toggle(key)}>
                    <b className={s.code}>{last.code}</b>
                    <span className={s.comp}>{last.component}</span>
                    <span className={`${s.n} num`}>×{total}</span>
                    <span className={`${s.at} num`}>{when(last.at, now)}</span>
                    <span className={s.msg} title={last.message}>
                      {last.message}
                    </span>
                  </button>
                  {open.has(key) && (
                    <ul className={s.recs} aria-label={key}>
                      {records.map((r, i) => {
                        const turn = r.trace_id ?? r.turn_id;
                        return (
                          <li key={i} className={s.rec}>
                            <span className={`${s.at} num`}>{when(r.at, now)}</span>
                            <span className={s.msg}>
                              {r.count > 1 && <span className={`${s.n} num`}>×{r.count}</span>}
                              {r.message}
                              {r.detail && <span className={s.detail}>{r.detail}</span>}
                            </span>
                            {turn && (
                              <Btn size="sm" variant="text" onClick={() => go({ page: 'diag', tab: 'turns', turn })}>
                                {t('errors.toTurns')}
                              </Btn>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Region>
    </>
  );
});
