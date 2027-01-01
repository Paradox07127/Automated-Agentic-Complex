// Mission list pieces: list title, chapter groups and their task rows on the shared Row.
import { minSec } from '../../domain/time';
import { memo, useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, Icon, Pill, Row as Cell, SecHead, useGameClip } from '../../ui';
import { useLeftUntil } from '../../features/approval';
import { useRowIn } from './motion';
import type { Timed } from '../../domain/timed';
import type { ListRow, RowGroup, Shape } from './rows';
import { reminderWhen } from './timed';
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

/** The running row's two rings around ◎. */
function Rings() {
  const ref = useRef<HTMLSpanElement>(null);
  const clip = useGameClip(gameClips.missionTrackLoop, ref, { autoplay: true });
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

function Countdown({ until }: { until: number }) {
  const { t } = useTranslation('tasks');
  const left = useLeftUntil(until) ?? 0;
  const text = minSec(left);
  const label = t('rows.left', { time: text });
  return (
    <span className={`${styles.countdown} num`} data-stub="ClockTag" title={label} aria-label={label}>
      {text}
    </span>
  );
}

interface RowProps {
  row: ListRow;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
}

/** Rows are rebuilt on every clock tick; one redraws only when what it shows changed. */
const sameRow = (a: RowProps, b: RowProps) => a.index === b.index && a.selected === b.selected && a.onSelect === b.onSelect && JSON.stringify(a.row) === JSON.stringify(b.row);

const Row = memo(function Row({ row, index, selected, onSelect }: RowProps) {
  const { t } = useTranslation('tasks');
  const ref = useRowIn<HTMLDivElement>(index);
  const tracked = row.shape === 'trk' || row.shape === 'trkY';
  const sub = [row.state, ...row.sub].join(' · ');
  return (
    <div ref={ref} className={styles.cell}>
      <Cell
        data-g="cell"
        data-row={row.id}
        data-nav-target={`task-${row.id}`}
        category={row.category}
        selected={selected}
        icon={row.icon ? <Icon name={row.icon} size={28} /> : <Icon name="g-task" size={34} />}
        title={row.title}
        sub={sub}
        tip={`${row.title} │ ${sub}`}
        tag={row.filesMissing && <Pill tone="warn">{t('rows.filesMissing')}</Pill>}
        badge={row.tag != null && <Countdown until={row.tag} />}
        right={!tracked && <ShapeMark shape={row.shape} />}
        track={tracked ? t('rows.track') : undefined}
        onClick={() => onSelect(row.id)}
      />
      {tracked && !selected && <Rings />}
    </div>
  );
}, sameRow);

function ReminderRow({ c, index, now, busy, selected, onSelect, onCancel }: { c: Timed; index: number; now: number; busy: boolean; selected: boolean; onSelect: (id: string) => void; onCancel: (c: Timed, e: MouseEvent) => void }) {
  const { t } = useTranslation(['tasks', 'common']);
  const ref = useRowIn<HTMLDivElement>(index);
  const when = reminderWhen(c, now);
  return (
    <div ref={ref} className={styles.cell}>
      <Cell
        data-g="cell"
        data-row={c.id}
        category="timed"
        selected={selected}
        onClick={() => onSelect(c.id)}
        icon={<Icon name="g-task" size={34} />}
        title={c.text}
        sub={when}
        tip={`${c.text} │ ${when}`}
        right={
          // A click on the key does not also select the row.
          <span onClick={(e) => e.stopPropagation()}>
            <Btn size="sm" variant="ghost" label={t('reminders.cancel', { text: c.text })} loading={busy} onClick={(e) => onCancel(c, e)}>
              {t('common:actions.cancel')}
            </Btn>
          </span>
        }
      />
    </div>
  );
}

/** One chapter of `count` rows under its title. */
function Chapter({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className={gs.grp} aria-label={title}>
      <SecHead title={title} count={count} block />
      <div className={gs.rows} role="group" aria-label={title}>
        {children}
      </div>
    </section>
  );
}

/** 提醒: what and when, and 取消 on the row. */
export function ReminderGroup({ rows, now, busy, selected, onSelect, onCancel }: { rows: readonly Timed[]; now: number; busy: (id: string) => boolean; selected: string | null; onSelect: (id: string) => void; onCancel: (c: Timed, e: MouseEvent) => void }) {
  const { t } = useTranslation('tasks');
  return (
    <Chapter title={t('reminders.group')} count={rows.length}>
      {rows.map((c, i) => (
        <ReminderRow key={c.id} c={c} index={i} now={now} busy={busy(c.id)} selected={c.id === selected} onSelect={onSelect} onCancel={onCancel} />
      ))}
    </Chapter>
  );
}

/** `start` numbers the rows' fade-in across groups. */
export function Group({ group, start, selected, onSelect }: { group: RowGroup; start: number; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <Chapter title={group.title} count={group.rows.length}>
      {group.rows.map((r, i) => (
        <Row key={r.id} row={r} index={start + i} selected={r.id === selected} onSelect={onSelect} />
      ))}
    </Chapter>
  );
}
