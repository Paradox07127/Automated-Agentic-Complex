import type { CSSProperties, ReactNode } from 'react';
import { Icon, type IconName } from '../../../ui/Icon';
import type { CollapseTimer } from './useCollapse';
import styles from './NoticeStrip.module.css';

/** The colour of a strip's kind: 任务蓝 a reminder, yellow a result, red a failure, 红点橙 usage and voice. */
export type NoticeTone = 'remind' | 'done' | 'error' | 'warn';

export interface NoticeStripProps {
  tone: NoticeTone;
  /** Before the word; a reminder has none, its blue edge and word say it. */
  icon?: IconName | undefined;
  /** The kind's word in the head row. */
  word: string;
  /** At the head row's right end: how long ago a reminder came, 刚刚 for a result. */
  time?: string | undefined;
  /** The body text, three lines at most. */
  text?: string;
  /** Its one action (打开, 查看详情). */
  one?: ReactNode;
  /** ✕, inside the top right corner, on hover only. */
  close?: ReactNode;
  /** The time line along the bottom. */
  timer?: CollapseTimer | null;
  /** A stack card shown in the strip without its own frame, and the bubble's notes. */
  children?: ReactNode;
}

/**
 * A system event beside her (the game's mission toast): a square HUD band with its kind's colour down the left edge, the
 * kind's row, the text, one action and a 2 px time line. It opens sideways from the left.
 */
export function NoticeStrip({ tone, icon, word, time, text, one, close, timer, children }: NoticeStripProps) {
  return (
    <div className={styles.strip} data-strip="" data-tone={tone} data-region="" role={tone === 'error' ? 'alert' : 'status'}>
      <p className={styles.head}>
        {icon && <Icon name={icon} size={16} />}
        <b>{word}</b>
        {time && <span className={styles.time}>{time}</span>}
      </p>
      {text && <p className={styles.text}>{text}</p>}
      {children}
      {one && <div className={styles.one}>{one}</div>}
      {timer && (
        <span
          key={timer.key}
          className={styles.timer}
          data-bubble-timer=""
          data-paused={timer.paused ? '' : undefined}
          aria-hidden="true"
          style={{ '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.total > 0 ? timer.ms / timer.total : 1) } as CSSProperties}
        />
      )}
      {close && <div className={styles.close}>{close}</div>}
    </div>
  );
}
