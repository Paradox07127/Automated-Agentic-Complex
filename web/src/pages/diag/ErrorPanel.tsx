// The shell's error.jsonl and agentd's agentd-error.jsonl (`logs.errors`), one row per component and code.
import { memo, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { ErrorRecordRow } from '../../bridge/logs';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, Region, SecHead } from '../../ui';
import { failureLine } from '../../domain/errorText';
import type { NavTarget } from '../../shell/nav';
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

export const ErrorPanel = memo(function ErrorPanel({ now, go, dev, turn: asked }: { now: number; go: (to: NavTarget) => void; dev: boolean; turn: string | null }) {
  const { t } = useTranslation('diag');
  const q = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors() });
  const groups = useMemo(() => q.data && groupsOf(q.data.records), [q.data]);
  const isAsked = (r: ErrorRecordRow) => asked != null && (r.turn_id === asked || r.trace_id === asked);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  // The asked turn's group opens once it is read; closed by hand, it stays closed.
  const want = groups?.find((g) => g.records.some(isAsked))?.key ?? null;
  const [opened, setOpened] = useState<string | null>(null);
  if (want !== opened) {
    setOpened(want);
    if (want) setOpen(new Set(open).add(want));
  }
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
                  <button type="button" className={s.head} data-plain={!dev || undefined} aria-expanded={open.has(key)} onClick={() => toggle(key)}>
                    {dev && <b className={s.code}>{last.code}</b>}
                    {dev && <span className={s.comp}>{last.component}</span>}
                    <span className={`${s.n} num`}>×{total}</span>
                    <span className={`${s.at} num`}>{when(last.at, now)}</span>
                    <span className={s.msg} title={dev ? last.message : failureLine({ code: last.code })}>
                      {dev ? last.message : failureLine({ code: last.code })}
                    </span>
                  </button>
                  {open.has(key) && (
                    <ul className={s.recs} aria-label={dev ? key : failureLine({ code: last.code })}>
                      {records.map((r, i) => {
                        const turn = r.trace_id ?? r.turn_id;
                        return (
                          <li key={i} className={s.rec} data-nav-target={isAsked(r) ? `error-${asked}` : undefined}>
                            <span className={`${s.at} num`}>{when(r.at, now)}</span>
                            <span className={s.msg}>
                              {(r.count > 1 || !dev) && <span className={`${s.n} num`}>×{r.count}</span>}
                              {dev && r.message}
                              {dev && r.detail && <span className={s.detail}>{r.detail}</span>}
                            </span>
                            {dev && turn && (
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
