// Mission list pieces: list title, chapter groups and their task rows on the shared Row.
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import type { VisualStateKey } from '../../domain/states';
import { Icon, Pill, pickTracks, Row as Cell, SecHead, useCountdown, useGameClip } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { Clock } from './Glyphs';
import { useRowIn } from './motion';
import type { ListRow, RowGroup, Shape } from './rows';
import page from './Page.module.css';
import gs from './Group.module.css';
import styles from './List.module.css';

/** ListTitleNode for the ungrouped 历史记录: count and yellow bracket (the tab already names the list); `extra` sits after it (the search box). */
export function ListHead({ count, extra }: { count: number | null; extra?: ReactNode }) {
  return (
    <div className={page.lhead}>
      <span className={page.ln} aria-hidden="true" />
      <b className={`num ${page.total}`}>[{count ?? '—'}]</b>
      <span className={page.br} aria-hidden="true" />
      {extra}
    </div>
  );
}

/** The running row's two rings around ◎ (missionTrackLoop's ring and ring2). */
const TRACK = pickTracks(gameClips.missionTrackLoop, ['ring', 'ring2']);

function Rings() {
  const ref = useRef<HTMLSpanElement>(null);
  useGameClip(TRACK, ref, { autoplay: true });
  return (
    <span ref={ref} className={styles.rings} aria-hidden="true">
      <i data-g="ring" />
      <i data-g="ring2" />
    </span>
  );
}

/** End marks of rows that are no longer tracked: forbid (failed), check (done), hatch (queued, paused, stopped). */
function ShapeMark({ shape }: { shape: Shape }) {
  if (shape === 'forbid')
    return (
      <svg className={styles.forbid} viewBox="0 0 30 30" aria-hidden="true">
        <circle cx="15" cy="15" r="11" fill="none" stroke="currentColor" strokeWidth="2.6" />
        <path d="M7 7l16 16" stroke="currentColor" strokeWidth="2.6" />
      </svg>
    );
  if (shape === 'ok')
    return (
      <svg className={styles.okc} viewBox="0 0 30 30" aria-hidden="true">
        <circle cx="15" cy="15" r="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeDasharray="60 8" transform="rotate(-30 15 15)" />
        <path d="M9 15.5l4 4 8-8.5" fill="none" stroke="currentColor" strokeWidth="2.8" />
      </svg>
    );
  return <span className={styles.hatch} aria-hidden="true" />;
}

function Countdown({ seconds }: { seconds: number }) {
  const left = useCountdown(seconds) ?? 0;
  return (
    <span className="num">
      {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
    </span>
  );
}

function Tag({ tag }: { tag: NonNullable<ListRow['tag']> }) {
  return (
    <Pill tone={tag.tone === 'y' ? 'attention' : 'paper'}>
      {tag.icon === 'clock' && <Clock />}
      {tag.icon === 'chat' && <Icon name="send" size={12} />}
      {tag.clock != null ? <Countdown seconds={tag.clock} /> : tag.text}
    </Pill>
  );
}

/** The row's state lamp, read off its end shape. */
const LAMP: Record<Shape, VisualStateKey> = { trk: 'running', trkY: 'waiting', hatch: 'paused', forbid: 'failed', ok: 'done' };

export interface RowProps {
  row: ListRow;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
}

export function Row({ row, index, selected, onSelect }: RowProps) {
  const { t } = useTranslation('tasks');
  const ref = useRowIn<HTMLDivElement>(index);
  const tracked = row.shape === 'trk' || row.shape === 'trkY';
  return (
    <div ref={ref} className={styles.cell}>
      <Cell
        data-g="cell"
        data-src={row.src}
        data-row={row.id}
        data-nav-target={`task-${row.id}`}
        category={row.category}
        selected={selected}
        title={row.title}
        sub={
          <>
            <StatusLamp size="sm" state={LAMP[row.shape]} label={row.state} />
            {row.sub.map((s) => ` │ ${s}`).join('')}
          </>
        }
        tip={[row.title, row.state, ...row.sub].join(' │ ')}
        badge={row.tag && <Tag tag={row.tag} />}
        right={
          <>
            {row.progress && (
              <span className={`${styles.prog} num`} title={t('rows.step', row.progress)}>
                {row.progress.n}/{row.progress.total}
              </span>
            )}
            {!tracked && <ShapeMark shape={row.shape} />}
          </>
        }
        track={tracked ? t('rows.track') : undefined}
        onClick={() => onSelect(row.id)}
      />
      {tracked && !selected && <Rings />}
    </div>
  );
}

/** One chapter of rows; `start` numbers the rows' fade-in across groups. */
export function Group({ group, start, selected, onSelect }: { group: RowGroup; start: number; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <section className={gs.grp} aria-label={group.title}>
      <SecHead title={group.title} count={group.rows.length} info={group.note} />
      <div className={gs.rows} role="group" aria-label={group.title}>
        {group.rows.map((r, i) => (
          <Row key={r.id} row={r} index={start + i} selected={r.id === selected} onSelect={onSelect} />
        ))}
      </div>
    </section>
  );
}
