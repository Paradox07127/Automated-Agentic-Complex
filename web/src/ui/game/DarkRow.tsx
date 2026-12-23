import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { Diamond } from './Marks';
import styles from './DarkRow.module.css';

/** 左格状态 */
type DarkRowMark = 'play' | 'missing' | 'warn' | 'ok' | 'new';

/** 行内的小标签（动作的「表情」「相机」、舞蹈的「镜头」「音乐」） */
interface DarkRowChip {
  label: string;
  off?: boolean;
}

/** ▶ 深色行（.g-lrow） */
export interface DarkRowProps {
  title: ReactNode;
  sub?: ReactNode;
  mark?: DarkRowMark;
  lead?: ReactNode;
  noLead?: boolean;
  state?: 'busy' | 'fail';
  compact?: boolean;
  kind?: 'voice' | 'motion' | 'dance';
  tag?: ReactNode;
  meta?: ReactNode;
  chips?: DarkRowChip[];
  len?: ReactNode;
  label?: ReactNode;
  queue?: number;
  onAdd?: () => void;
  addLabel?: string;
  /** 「+」不能用的原因：给了就灰掉、不响应点击 */
  addOff?: string | null | undefined;
  selected?: boolean;
  end?: ReactNode;
  /** 给了就是按钮（左格加主体），选中写 aria-pressed；不给是静态行 */
  onPress?: () => void;
}

/** What a screen reader hears after the name for each mark. */
const SAY = { missing: 'game:darkRow.missing', warn: 'common:status.error', new: 'common:status.pending' } as const satisfies Partial<Record<DarkRowMark, string>>;

function Glyph({ mark }: { mark: DarkRowMark }) {
  if (mark === 'new') return <Diamond size={8} />;
  // ▶ (.pl::before): an 8×10 triangle.
  if (mark === 'play') return <i className={styles.tri} />;
  const path = {
    missing: (
      <g fill="none" stroke="currentColor" strokeWidth="2.2">
        <circle cx="12" cy="12" r="7.5" />
        <path d="M6.8 17.2 17.2 6.8" />
      </g>
    ),
    warn: <path d="M12 3.5 21.5 20h-19zM12 10v4.5M12 16.5v2" fill="none" stroke="currentColor" strokeWidth="2.2" />,
    ok: <path d="M4.5 12.5 10 18 19.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.6" />,
  }[mark];
  return (
    <svg className={styles.glyph} viewBox="0 0 24 24" width="16" height="16" focusable="false">
      {path}
    </svg>
  );
}

export function DarkRow({ title, sub, mark = 'play', lead, noLead, state, compact, kind, tag, meta, chips, len, label, queue, onAdd, addLabel, addOff, selected = false, end, onPress }: DarkRowProps) {
  const { t } = useTranslation(['game', 'common']);
  const say = !noLead && mark in SAY ? t(SAY[mark as keyof typeof SAY]) : '';
  const inner = (
    <>
      {!noLead && (
        <span className={styles.lead} aria-hidden="true" data-lead="">
          {lead ?? <Glyph mark={mark} />}
        </span>
      )}
      <span className={styles.title}>{title}</span>
      {tag != null && <span className={styles.tag}>{tag}</span>}
      {meta != null && <span className={styles.meta}>{meta}</span>}
      {sub != null && (
        <span className={styles.sub} data-sub="">
          {sub}
        </span>
      )}
      {chips != null && (
        <span className={styles.chips}>
          {chips.map((c) => (
            <i key={c.label} data-off={c.off || undefined}>
              {c.label}
            </i>
          ))}
        </span>
      )}
      {label != null && <span className={styles.label}>{label}</span>}
      {len != null && <span className={`${styles.len} num`}>{len}</span>}
      {say && <span className={styles.vh}>{t('darkRow.markSuffix', { word: say })}</span>}
      {queue != null && <span className={styles.vh}>{t('darkRow.queued', { n: queue })}</span>}
    </>
  );
  return (
    <div
      className={styles.row}
      data-stub="DarkRow"
      data-mark={mark}
      data-kind={kind}
      data-compact={compact || undefined}
      data-selected={selected || undefined}
      data-state={state}
      data-no-lead={noLead || undefined}
      data-end={end != null || queue != null || onAdd != null || undefined}
      data-depth=""
    >
      {onPress ? (
        <button type="button" className={styles.hit} aria-pressed={selected} onClick={onPress}>
          {inner}
        </button>
      ) : (
        <div className={styles.hit}>{inner}</div>
      )}
      {queue != null && (
        <span className={`${styles.queue} num`} aria-hidden="true">
          {queue}
        </span>
      )}
      {onAdd && (
        <span className={styles.add}>
          <button
            type="button"
            aria-label={addLabel}
            aria-disabled={addOff != null || undefined}
            title={addOff ?? undefined}
            onClick={() => addOff == null && onAdd()}
          >
            +
          </button>
        </span>
      )}
      {end != null && <div className={styles.end}>{end}</div>}
    </div>
  );
}
