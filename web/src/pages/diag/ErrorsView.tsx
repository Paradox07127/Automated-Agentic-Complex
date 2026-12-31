import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ErrorRecordRow } from '../../bridge/logs';
import type { LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import { failureWords } from '../../domain/errorText';
import { FixActions } from '../../features/fix';
import { navigate as go } from '../../shell/nav';
import { Btn, Icon, Region } from '../../ui';
import { rowOfItem, ROWS, type RowId } from './coverage';
import { useErrors, when } from './errors';
import { settingsOf } from './services';
import { PART_OF } from './status';
import { viewLogs } from './useDiagActions';
import s from './ErrorsView.module.css';

export interface ErrorsViewProps {
  now: number;
  /** 开发者模式: codes, parts and raw text, the turn and the logs. */
  dev: boolean;
  /** The address's `item`: the service whose errors open. */
  item: string | null;
  /** A turn_id or trace_id: the record of that turn opens. */
  turn: string | null;
  logOf: (id: RowId) => LogSourceId;
}

/** What went wrong lately, by service; the picked one's records and the ways to put them right. */
export function ErrorsView({ now, dev, item, turn, logOf }: ErrorsViewProps) {
  const { t } = useTranslation(['diag', 'common', 'trace']);
  const { q, groups } = useErrors();
  const link = `${item ?? ''} ${turn ?? ''}`;
  const [picked, setPicked] = useState<{ from: string; id: RowId } | null>(null);
  const isAsked = (r: ErrorRecordRow) => turn != null && (r.turn_id === turn || r.trace_id === turn);
  return (
    <div className={s.view}>
      <Region q={{ status: q.status, data: groups, error: q.error, isFetching: q.isFetching, dataUpdatedAt: q.dataUpdatedAt, refetch: q.refetch }} what={t('errors.what')} reserve={{ rows: 6 }} empty={{ text: t('errors.none') }} shell>
        {(list) => {
          const linked = list.find((g) => g.records.some(isAsked)) ?? (item && list.find((g) => g.row === rowOfItem(item, (id) => list.some((x) => x.row === id))));
          const sel = (picked?.from === link && list.find((g) => g.row === picked.id)) || linked || list[0]!;
          return (
            <div className={s.split}>
              <nav className={s.list} aria-label={t('errors.title')}>
                {list.map((g) => {
                  const last = g.records[0]!;
                  return (
                    <button
                      key={g.row}
                      type="button"
                      className={s.row}
                      data-errors={g.row}
                      data-nav-target={`proc-${g === linked && item ? item : g.row}`}
                      aria-current={g === sel || undefined}
                      onClick={() => setPicked({ from: link, id: g.row })}
                    >
                      <span className={s.plate}>
                        <span className={s.glyph} aria-hidden="true">
                          <Icon name={ROWS[g.row].icon} size={20} />
                        </span>
                        <b className={s.name} title={ROWS[g.row].name()}>{ROWS[g.row].name()}</b>
                        <span className={s.line}>{failureWords({ code: last.code }, PART_OF[g.row]).reason}</span>
                      </span>
                      <span className={s.count}>
                        <span className={s.n}>×{g.total}</span>
                        <span className={s.at}>{when(last.at, now)}</span>
                      </span>
                    </button>
                  );
                })}
              </nav>
              <Records key={`${sel.row} ${link}`} row={sel.row} records={sel.records} asked={sel.records.find(isAsked)} turn={turn} now={now} dev={dev} log={logOf(sel.row)} />
            </div>
          );
        }}
      </Region>
    </div>
  );
}

/** One service's records, newest first; the asked one is open, else the newest. */
function Records({ row, records, asked, turn, now, dev, log }: { row: RowId; records: ErrorRecordRow[]; asked: ErrorRecordRow | undefined; turn: string | null; now: number; dev: boolean; log: LogSourceId }) {
  const { t } = useTranslation(['diag', 'common', 'trace']);
  const [open, setOpen] = useState<ReadonlySet<ErrorRecordRow>>(() => new Set([asked ?? records[0]!]));
  const to = settingsOf(row);
  const name = ROWS[row].name();
  const toggle = (r: ErrorRecordRow) =>
    setOpen((o) => {
      const n = new Set(o);
      if (!n.delete(r)) n.add(r);
      return n;
    });
  return (
    <section className={s.pane} aria-label={name}>
      <div className={s.head}>
        <span className={s.glyph} aria-hidden="true">
          <Icon name={ROWS[row].icon} size={20} />
        </span>
        <h3>{name}</h3>
        {to && (
          <Btn size="sm" go onClick={() => go(to)}>
            {t('common:actions.goToSettings')}
          </Btn>
        )}
        {dev && (
          <Btn size="sm" icon="file" onClick={() => viewLogs(log)}>
            {t('trace:page.viewLogs')}
          </Btn>
        )}
      </div>
      <ul className={s.recs}>
        {records.map((r, i) => {
          const words = failureWords({ code: r.code }, PART_OF[row]);
          const its = r.trace_id ?? r.turn_id;
          return (
            <li key={i} data-nav-target={r === asked ? `error-${turn}` : undefined}>
              <button type="button" className={s.rec} aria-expanded={open.has(r)} onClick={() => toggle(r)}>
                <Icon name="chev" size={12} />
                <span className={s.at}>{when(r.at, now)}</span>
                <span>{words.reason}</span>
                <span className={s.n}>×{r.count}</span>
              </button>
              {open.has(r) && (
                <div className={s.more}>
                  {words.next && <p>{words.next}</p>}
                  {dev && (
                    <div className={s.raw} data-selectable>
                      <span>
                        {r.component} │ {r.code}
                      </span>
                      <span>{r.message}</span>
                      {r.detail && <span>{r.detail}</span>}
                    </div>
                  )}
                  <div className={s.acts}>
                    {dev && its && (
                      <Btn size="sm" go onClick={() => go({ page: 'diag', tab: 'turns', turn: its })}>
                        {t('errors.toTurns')}
                      </Btn>
                    )}
                    {/* 复制诊断信息 stands in the bottom bar, the logs and the settings above. */}
                    <FixActions code={r.code} omit={['copy_diagnostics', 'reveal_logs', 'open_diag', 'open_kernel', 'open_voice_settings']} />
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
