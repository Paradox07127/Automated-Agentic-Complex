import type { HTMLAttributes, ReactNode, Ref } from 'react';
import styles from './TopicCell.module.css';

/** 话题卡（.g-conv，不带头像） */
export interface TopicCellProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: ReactNode;
  sub?: ReactNode;
  tag?: ReactNode;
  time?: string;
  mark?: ReactNode;
  lead?: boolean;
  selected?: boolean;
  onOpen: () => void;
  ref?: Ref<HTMLDivElement>;
}

export function TopicCell({ title, sub, tag, time, mark, lead, selected, onOpen, ...rest }: TopicCellProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      className={styles.card}
      data-stub="TopicCell"
      data-selected={selected || undefined}
      data-lead={lead || undefined}
      data-theme={selected ? undefined : 'dark'}
      onClick={onOpen}
      onKeyDown={(e) => {
        // Not a key typed in the card's title box.
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onOpen();
      }}
      {...rest}
    >
      {selected && (
        <>
          <span className={styles.rim} data-g="sel" aria-hidden="true" />
          <span className={styles.corners} data-g="selFrame" aria-hidden="true" />
        </>
      )}
      <span className={styles.tx}>
        {/* A cut title or line shows in full on hover. */}
        <b title={typeof title === 'string' ? title : undefined}>{title}</b>
        {sub != null && sub !== '' && <small title={typeof sub === 'string' ? sub : undefined}>{sub}</small>}
      </span>
      <span className={styles.end}>
        {tag ?? (time != null && <small className={`${styles.time} num`}>{time}</small>)}
        {mark}
      </span>
    </div>
  );
}

/** 话题栏的分组标题 */
export function TopicGroup({ icon, title, count }: { icon?: ReactNode; title: string; count?: number }) {
  return (
    <div className={styles.group} data-stub="TopicGroup">
      {icon}
      <span>{title}</span>
      {count != null && <em className="num">{count}</em>}
      <i aria-hidden="true" />
    </div>
  );
}
