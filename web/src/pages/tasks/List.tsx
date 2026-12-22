// Mission list pieces: list title, chapter groups and their task rows on the shared Row.
import { memo, useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, Icon, Pill, pickTracks, Row as Cell, useCountdown, useGameClip } from '../../ui';
import { ClockTag, KitGlyph, MissionHead } from '../../ui/game';
import type { WireCommitment } from '../overview/wire';
import { useRowIn } from './motion';
import { reminderWhen } from './reminders';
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
  const clip = useGameClip(TRACK, ref, { autoplay: true });
  // They turn only while the window is in front.
  useEffect(() => {
    const sync = () => void (document.hasFocus() ? clip.play() : clip.pause());
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
    };
  }, [clip]);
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
  const { t } = useTranslation('tasks');
  const left = useCountdown(seconds) ?? 0;
  const text = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return <ClockTag label={t('rows.left', { time: text })}>{text}</ClockTag>;
}

function Tag({ tag }: { tag: NonNullable<ListRow['tag']> }) {
  if (tag.clock != null) return <Countdown seconds={tag.clock} />;
  return (
    <Pill tone={tag.tone === 'y' ? 'attention' : 'paper'}>
      {tag.icon === 'chat' && <Icon name="send" size={12} />}
      {tag.text}
    </Pill>
  );
}

interface RowProps {
  row: ListRow;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
}

/** Rows are rebuilt on every clock tick; one redraws only when what it shows changed. */
const sameRow = (a: RowProps, b: RowProps) =>
  a.index === b.index &&
  a.selected === b.selected &&
  a.onSelect === b.onSelect &&
  a.row.id === b.row.id &&
  a.row.title === b.row.title &&
  a.row.state === b.row.state &&
  a.row.sub.join('\n') === b.row.sub.join('\n') &&
  a.row.shape === b.row.shape &&
  a.row.category === b.row.category &&
  a.row.src === b.row.src &&
  a.row.tag?.tone === b.row.tag?.tone &&
  a.row.tag?.text === b.row.tag?.text &&
  a.row.tag?.clock === b.row.tag?.clock &&
  a.row.tag?.icon === b.row.tag?.icon;

const Row = memo(function Row({ row, index, selected, onSelect }: RowProps) {
  const { t } = useTranslation('tasks');
  const ref = useRowIn<HTMLDivElement>(index);
  const tracked = row.shape === 'trk' || row.shape === 'trkY';
  const sub = [row.state, ...row.sub].join(' · ');
  return (
    <div ref={ref} className={styles.cell}>
      <Cell
        data-g="cell"
        data-src={row.src}
        data-row={row.id}
        data-nav-target={`task-${row.id}`}
        category={row.category}
        selected={selected}
        icon={<KitGlyph name="mission" size={34} />}
        title={row.title}
        sub={sub}
        tip={`${row.title} │ ${sub}`}
        badge={row.tag && <Tag tag={row.tag} />}
        right={!tracked && <ShapeMark shape={row.shape} />}
        track={tracked ? t('rows.track') : undefined}
        onClick={() => onSelect(row.id)}
      />
      {tracked && !selected && <Rings />}
    </div>
  );
}, sameRow);

interface ReminderRowProps {
  c: WireCommitment;
  index: number;
  now: number;
  busy: boolean;
  onCancel: (c: WireCommitment) => void;
}

function ReminderRow({ c, index, now, busy, onCancel }: ReminderRowProps) {
  const { t } = useTranslation(['tasks', 'common']);
  const ref = useRowIn<HTMLDivElement>(index);
  const when = reminderWhen(c, now);
  return (
    <div ref={ref} className={styles.cell}>
      <Cell
        data-g="cell"
        category="timed"
        icon={<KitGlyph name="mission" size={34} />}
        title={c.text}
        sub={when}
        tip={`${c.text} │ ${when}`}
        right={
          <Btn size="sm" variant="ghost" label={t('reminders.cancel', { text: c.text })} loading={busy} onClick={() => onCancel(c)}>
            {t('common:actions.cancel')}
          </Btn>
        }
      />
    </div>
  );
}

/** 提醒 under the schedules: what and when, and 取消 on the row; a row selects nothing. */
export function ReminderGroup({ rows, start, now, busy, onCancel }: { rows: readonly WireCommitment[]; start: number; now: number; busy: (id: string) => boolean; onCancel: (c: WireCommitment) => void }) {
  const { t } = useTranslation('tasks');
  const title = t('reminders.group');
  return (
    <section className={gs.grp} aria-label={title}>
      <MissionHead title={title} count={rows.length} />
      <div className={gs.rows} role="group" aria-label={title}>
        {rows.map((c, i) => (
          <ReminderRow key={c.id} c={c} index={start + i} now={now} busy={busy(c.id)} onCancel={onCancel} />
        ))}
      </div>
    </section>
  );
}

/** One chapter of rows; `start` numbers the rows' fade-in across groups. */
export function Group({ group, start, selected, onSelect }: { group: RowGroup; start: number; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <section className={gs.grp} aria-label={group.title}>
      <MissionHead title={group.title} count={group.rows.length} />
      <div className={gs.rows} role="group" aria-label={group.title}>
        {group.rows.map((r, i) => (
          <Row key={r.id} row={r} index={start + i} selected={r.id === selected} onSelect={onSelect} />
        ))}
      </div>
    </section>
  );
}
