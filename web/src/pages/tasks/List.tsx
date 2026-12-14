// Mission list pieces: list title, chapter groups, mission rows and their end shapes.
import { useRef, type ReactNode } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import i18next from '../../i18n';
import type { VisualStateKey } from '../../domain/states';
import { Icon, Pill, pickTracks, SecHead, useCountdown, useGameClip } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { Clock, Micro, TypeIcon } from './Glyphs';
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
/** The selected row's twill band growing from the left and its glow bar rising (missionCellSelect). */
const SELECT = pickTracks(gameClips.missionCellSelect, ['band', 'bar']);

function Rings() {
  const ref = useRef<HTMLSpanElement>(null);
  useGameClip(TRACK, ref, { autoplay: true });
  return (
    <span ref={ref} className={styles.rings}>
      <i data-g="ring" />
      <i data-g="ring2" />
    </span>
  );
}

function SelectFx() {
  const ref = useRef<HTMLSpanElement>(null);
  useGameClip(SELECT, ref, { autoplay: true });
  return (
    <span ref={ref} className={styles.sel} aria-hidden="true">
      <span className={styles.twill} data-g="band" />
      <span className={styles.glow} data-g="bar" />
    </span>
  );
}

/** The selected row's ◎: the game's tracking mark, still. */
function Tracked() {
  return (
    <span className={styles.trk} data-y="" data-sel="" aria-hidden="true">
      <svg viewBox="0 0 34 34">
        <circle cx="17" cy="17" r="13" fill="none" stroke="currentColor" strokeWidth="2.4" />
        <circle cx="17" cy="17" r="5" fill="currentColor" />
      </svg>
    </span>
  );
}

export function ShapeMark({ shape }: { shape: Shape }) {
  if (shape === 'trk' || shape === 'trkY')
    return (
      <span className={styles.trk} data-y={shape === 'trkY' || undefined} aria-hidden="true">
        <Rings />
        <svg viewBox="0 0 34 34">
          <circle cx="17" cy="17" r="13" fill="none" stroke="currentColor" strokeWidth="2.4" />
          <circle cx="17" cy="17" r="5" fill="currentColor" />
        </svg>
      </span>
    );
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
    <span className={gs.tag}>
      <Pill tone={tag.tone === 'y' ? 'attention' : 'paper'}>
        {tag.icon === 'clock' && <Clock />}
        {tag.icon === 'chat' && <Icon name="send" size={12} />}
        {tag.clock != null ? <Countdown seconds={tag.clock} /> : tag.text}
      </Pill>
    </span>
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
  const step = row.progress && i18next.t('tasks:rows.step', row.progress);
  const ref = useRowIn<HTMLButtonElement>(index);
  return (
    <button
      ref={ref}
      type="button"
      role="option"
      className={styles.row}
      data-g="cell"
      data-src={row.src}
      data-row={row.id}
      data-nav-target={`task-${row.id}`}
      aria-selected={selected}
      aria-label={[row.title, row.state, step].filter(Boolean).join('，')}
      onClick={() => onSelect(row.id)}
    >
      {selected && <SelectFx />}
      {row.tag && <Tag tag={row.tag} />}
      <span className={styles.ico} aria-hidden="true">
        <TypeIcon kind={row.src} />
      </span>
      <span className={styles.dv} aria-hidden="true" />
      <span className={styles.tt}>
        <span className={styles.tl}>
          <b title={row.title}>{row.title}</b>
          {row.progress && (
            <span className={`${styles.prog} num`} aria-hidden="true">
              {row.progress.n}/{row.progress.total}
            </span>
          )}
        </span>
        <small title={[row.state, ...row.sub].join(' │ ')}>
          <StatusLamp size="sm" state={LAMP[row.shape]} label={row.state} />
          {row.sub.map((s) => ` │ ${s}`).join('')}
        </small>
      </span>
      {row.who && (
        <span className={styles.who} aria-hidden="true">
          <span data-mono={row.src === 'code' || undefined}>{row.who}</span>
        </span>
      )}
      <Micro className={styles.micro} />
      <span className={styles.rn}>
        {selected ? <Tracked /> : <ShapeMark shape={row.shape} />}
      </span>
    </button>
  );
}

/** One chapter card of rows; `start` numbers the rows' fade-in across groups. */
export function Group({ group, start, selected, onSelect }: { group: RowGroup; start: number; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <section className={gs.grp} aria-label={group.title}>
      <SecHead title={group.title} count={group.rows.length} info={group.note} />

      <div className={gs.rows} role="listbox" aria-label={group.title}>
        {group.rows.map((r, i) => (
          <Row key={r.id} row={r} index={start + i} selected={r.id === selected} onSelect={onSelect} />
        ))}
      </div>
    </section>
  );
}
