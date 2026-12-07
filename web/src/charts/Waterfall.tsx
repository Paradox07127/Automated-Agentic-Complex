import type { KeyboardEvent } from 'react';
import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import i18next from '../i18n';
import { formatDuration, formatMs, stateVisual, type TurnStage } from '../domain';
import { useChartLabel } from './ChartLabel';
import { ChartLegend, type LegendItem } from './ChartLegend';
import { DataTable, TableToggle } from './ChartTable';
import { fraction, offsetTickLabel, offsetTicks } from './scale';
import { SHAPE_CHAR, StateMark } from './StateMark';
import common from './chart.module.css';
import palette from './palette.module.css';
import styles from './Waterfall.module.css';

export interface WaterfallRow {
  id: string;
  label: string;
  stages: TurnStage[];
  /** 这条泳道自己的终止节点（每次运行各自成败）；不给时最后一行用 `terminal` */
  terminal?: 'ok' | 'failed' | null;
}

/** 瀑布：底 chart-bg，已完成次墨、当前段墨色亮端、失败黄旗、打断 □；关键时刻竖虚线；选中段 trace 描边；图例在图下带计数；带表格视图。 */
export interface WaterfallProps {
  /** 行：每个 generation 一条泳道，或一轮的各阶段 */
  rows: WaterfallRow[];
  /** 时间轴总长（ms），偏移都相对起点 */
  totalMs: number;
  /** 读屏名称 */
  label: string;
  /** 工具刻度（8 高）；`highlight` 的刻度画主序列色，其余变淡 */
  ticks?: Array<{ row: string; atMs: number; durationMs: number; label: string; highlight?: boolean }>;
  /** 关键时刻竖线，例如「首字 1.24 s（模型后 0.86 s）」 */
  marks?: Array<{ atMs: number; label: string }>;
  /** 整体结果（页头读数，也是最后一行的默认终止节点）：成功 ✓、失败 ✕ */
  terminal?: 'ok' | 'failed' | null;
  /** 选中段 */
  selected?: { row: string; index: number } | null;
  /** 以表格查看 */
  table?: boolean;
  /** 点段 */
  onPick?: (row: string, index: number) => void;
  /** 要强调的行 id：这一行的段用强调色，其余墨色灰阶 */
  emph?: string;
}

export interface WaterfallSegment {
  row: string;
  rowLabel: string;
  index: number;
  stage: TurnStage;
  /** Status text for tables and tooltips; an interrupt names its mark, e.g. 「□ 打断 · ptt」. */
  status: string;
}

/** Every stage as drawn, row by row. */
export function waterfallSegments(rows: ReadonlyArray<WaterfallRow>, marks: ReadonlyArray<{ atMs: number; label: string }> = []): WaterfallSegment[] {
  return rows.flatMap((r) =>
    r.stages.map((s, index) => {
      const v = stateVisual(s.status);
      const endMark = s.status === 'interrupted' ? marks.find((m) => Math.abs(m.atMs - (s.start_ms + s.duration_ms)) <= 1) : undefined;
      return { row: r.id, rowLabel: r.label, index, stage: s, status: `${SHAPE_CHAR[v.shape]} ${endMark ? endMark.label : v.label}` };
    }),
  );
}

/** Stage length: `ms`/`s` under a minute, `m` above (domain formatters). */
function stageDuration(ms: number): string {
  return ms < 60_000 ? formatMs(ms) : formatDuration(ms);
}

/** Wall time a row covers: first start to last end. */
export function rowSpan(r: WaterfallRow): number {
  if (r.stages.length === 0) return 0;
  return Math.max(...r.stages.map((s) => s.start_ms + s.duration_ms)) - Math.min(...r.stages.map((s) => s.start_ms));
}

const LEGEND = [
  ['done', 'common:status.completed'],
  ['current', 'charts:waterfall.current'],
  ['failed', 'common:status.failed'],
  ['interrupted', 'charts:waterfall.interrupted'],
] as const satisfies ReadonlyArray<readonly [TurnStage['status'], string]>;

/** Legend items: one per stage status present, with the drawn swatch. */
export function waterfallLegend(segs: ReadonlyArray<WaterfallSegment>): LegendItem[] {
  return LEGEND.flatMap(([status, label]) => {
    const count = segs.filter((s) => s.stage.status === status).length;
    return count > 0 ? [{ key: status, label: i18next.t(label), count, mark: <i className={styles.sw} data-status={status} aria-hidden="true" /> }] : [];
  });
}

export function Waterfall({ rows, totalMs, label, ticks = [], marks = [], terminal = null, selected = null, table = false, onPick, emph }: WaterfallProps) {
  const { t } = useTranslation(['charts', 'common']);
  const [tbl, setTbl] = useState(table);
  const segs = waterfallSegments(rows, marks);
  const span = Math.max(1, totalMs, ...segs.map((s) => s.stage.start_ms + s.stage.duration_ms));
  const longest = segs.reduce<WaterfallSegment | null>((a, s) => (a == null || s.stage.duration_ms > a.stage.duration_ms ? s : a), null);
  const [sel, setSel] = useState<{ row: string; index: number } | null>(selected);
  const selKey = sel ? `${sel.row}:${sel.index}` : null;
  const selSeg = segs.find((s) => `${s.row}:${s.index}` === selKey);
  const X = (ms: number) => fraction(ms, span);
  const axis = offsetTicks(span);
  const pick = (s: WaterfallSegment) => {
    setSel({ row: s.row, index: s.index });
    onPick?.(s.row, s.index);
  };
  const onKey = (e: KeyboardEvent) => {
    if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key) || segs.length === 0) return;
    e.preventDefault();
    const i = segs.findIndex((s) => `${s.row}:${s.index}` === selKey);
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = segs[Math.max(0, Math.min(segs.length - 1, i < 0 ? 0 : i + d))];
    if (next) pick(next);
  };
  const tip = (s: WaterfallSegment) => `${s.rowLabel} │ ${s.stage.name}\n+${offsetTickLabel(s.stage.start_ms, span)} │ ${stageDuration(s.stage.duration_ms)}\n${s.status}`;
  const lastRow = rows.at(-1);
  const anyHl = ticks.some((tk) => tk.highlight);
  const endOf = (id: string) => Math.max(...segs.filter((s) => s.row === id).map((s) => s.stage.start_ms + s.stage.duration_ms), 0);
  const legend = waterfallLegend(segs);
  const lbl = useChartLabel(
    label,
    [
      t('waterfall.summary', { count: segs.length, total: stageDuration(totalMs) }),
      longest && t('waterfall.slowestClause', { name: longest.stage.name, duration: stageDuration(longest.stage.duration_ms) }),
      terminal && (terminal === 'ok' ? t('waterfall.ok') : t('common:status.failed')),
    ]
      .filter(Boolean)
      .join(t('sep.clause')),
  );
  if (segs.length === 0) {
    return (
      <figure data-stub="Waterfall" data-total={totalMs} data-empty="" className={styles.root}>
        <p className={common.emptyLine}>{t('waterfall.empty', { label })}</p>
      </figure>
    );
  }
  return (
    <figure data-stub="Waterfall" data-total={totalMs} data-terminal={terminal ?? undefined} data-selected={selKey ?? undefined} data-table={tbl || undefined} aria-label={label} className={`${palette.palette} ${styles.root}`}>
      <div className={common.head}>
        <span className={common.headText}>
          <Trans t={t} i18nKey="waterfall.total" values={{ duration: stageDuration(totalMs) }} components={{ num: <span className={common.num} /> }} />
          {longest && (
            <>
              {' '}
              │ <Trans t={t} i18nKey="waterfall.slowest" values={{ name: longest.stage.name, duration: stageDuration(longest.stage.duration_ms) }} components={{ num: <span className={common.num} /> }} />
            </>
          )}
          {terminal && <> │ {terminal === 'ok' ? `✓ ${t('waterfall.ok')}` : `✕ ${t('common:status.failed')}`}</>}
        </span>
        <span className={common.spacer} />
        <TableToggle on={tbl} onToggle={setTbl} />
      </div>
      {tbl ? (
        <DataTable
          caption={label}
          columns={[{ label: t('waterfall.colRow') }, { label: t('waterfall.colStage') }, { label: t('waterfall.colStart') }, { label: t('waterfall.colDuration'), align: 'right' }, { label: t('waterfall.colStatus') }]}
          selected={selKey}
          onRow={(k) => {
            const s = segs.find((x) => `${x.row}:${x.index}` === k);
            if (s) pick(s);
          }}
          rows={segs.map((s) => ({
            key: `${s.row}:${s.index}`,
            cells: [s.rowLabel, s.stage.name, `+${offsetTickLabel(s.stage.start_ms, span)}`, stageDuration(s.stage.duration_ms), <StateMark key="s" state={s.stage.status} label={s.status.slice(2)} />],
          }))}
        />
      ) : (
        <div className={styles.grid} role="group" tabIndex={0} aria-label={t('waterfall.gridLabel', { label })} onKeyDown={onKey}>
          {marks.length > 0 && (
            <div className={styles.row} aria-hidden="true">
              <span />
              <div className={styles.marks}>
                {marks.map((m) => (
                  <span key={m.label} className={styles.markLabel} style={{ left: `${X(m.atMs) * 100}%` }} data-edge={X(m.atMs) > 0.75 ? 'end' : undefined}>
                    {m.label}
                  </span>
                ))}
              </div>
              <span />
            </div>
          )}
          {rows.map((r) => {
            const rowTicks = ticks.filter((tk) => tk.row === r.id);
            const end = r.terminal !== undefined ? r.terminal : r === lastRow ? terminal : null;
            return (
              <div key={r.id} className={styles.row} data-emph={r.id === emph || undefined}>
                <span className={styles.rowLabel} title={r.label}>
                  {r.label}
                </span>
                <div className={styles.track} data-tools={rowTicks.length > 0 || undefined}>
                  {marks.map((m) => (
                    <i key={m.label} className={styles.markLine} style={{ left: `${X(m.atMs) * 100}%` }} />
                  ))}
                  {segs
                    .filter((s) => s.row === r.id)
                    .map((s) => (
                      <button
                        key={s.index}
                        type="button"
                        tabIndex={-1}
                        className={`${styles.seg} ${common.tip}`}
                        data-status={s.stage.status}
                        data-selected={`${s.row}:${s.index}` === selKey || undefined}
                        data-start={s.stage.start_ms}
                        data-duration={s.stage.duration_ms}
                        data-tip={tip(s)}
                        aria-label={tip(s).replace(/\n/g, t('sep.clause'))}
                        style={{ left: `${X(s.stage.start_ms) * 100}%`, width: `max(3px, calc(${X(s.stage.duration_ms) * 100}% - 2px))` }}
                        onClick={() => pick(s)}
                      />
                    ))}
                  {rowTicks.map((tk) => (
                    <i key={`${tk.atMs}-${tk.label}`} className={`${styles.tool} ${common.tip}`} data-hl={anyHl ? (tk.highlight ? 'on' : 'off') : undefined} data-tip={`${tk.label}\n+${offsetTickLabel(tk.atMs, span)} │ ${stageDuration(tk.durationMs)}`} style={{ left: `${X(tk.atMs) * 100}%`, width: `max(2px, ${X(tk.durationMs) * 100}%)` }} />
                  ))}
                  {end && (
                    <span className={styles.terminal} data-terminal={end} role="img" aria-label={r === lastRow ? t(end === 'ok' ? 'waterfall.finalOk' : 'waterfall.finalFailed') : t(end === 'ok' ? 'waterfall.rowOk' : 'waterfall.rowFailed', { row: r.label })} style={{ left: `${X(endOf(r.id)) * 100}%` }}>
                      {end === 'ok' ? '✓' : '✕'}
                    </span>
                  )}
                </div>
                <span className={styles.rowValue}>{stageDuration(rowSpan(r))}</span>
              </div>
            );
          })}
          {lbl.text}
          <div className={styles.row} {...lbl.img}>
            <span />
            <div className={styles.axis}>
              {axis.map((ms) => (
                <span key={ms} className={styles.tick} style={{ left: `${X(ms) * 100}%` }}>
                  {offsetTickLabel(ms, span)}
                </span>
              ))}
            </div>
            <span />
          </div>
        </div>
      )}
      {!tbl && legend.length > 0 && <ChartLegend items={legend} />}
      {selSeg && (
        <p className={styles.selLine} aria-live="polite">
          <b>{selSeg.stage.name}</b> │ <span className={common.num}>+{offsetTickLabel(selSeg.stage.start_ms, span)} │ {stageDuration(selSeg.stage.duration_ms)}</span> │ {selSeg.status}
        </p>
      )}
    </figure>
  );
}
