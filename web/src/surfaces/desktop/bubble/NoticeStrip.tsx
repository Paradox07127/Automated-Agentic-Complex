import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { gameClips } from '../../../design/gameClips.generated';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { Icon, type IconName } from '../../../ui/Icon';
import type { CollapseTimer } from './useCollapse';
import styles from './NoticeStrip.module.css';

/** The colour of a strip's kind: 任务蓝 a reminder, yellow a result, red a failure, 红点橙 usage and voice. */
export type NoticeTone = 'remind' | 'done' | 'error' | 'warn';

export interface NoticeStripProps {
  tone: NoticeTone;
  /** Before the word; a reminder has none, its blue band and word say it. */
  icon?: IconName | undefined;
  /** The kind's word in the head row. */
  word: string;
  /** At the head row's right end: how long ago a reminder came, 刚刚 for a result. */
  time?: string | undefined;
  /** The body text, three lines at most. */
  text?: string;
  /** Its one action (打开, 查看详情). */
  one?: ReactNode;
  /** ✕, on the top right corner, on hover only. */
  close?: ReactNode;
  /** The time line along the bottom. */
  timer?: CollapseTimer | null;
  /** A stack card shown in the strip without its own frame, and the bubble's notes. */
  children?: ReactNode;
}

/**
 * A system event beside her (the game's band toast): the kind's word on a band of its colour across the top, the text on a
 * square HUD panel, one action and a 2 px time line. It opens sideways from the left as the game's toast does (toastIn:
 * the strip widens, then the text and the word flicker on).
 */
export function NoticeStrip({ tone, icon, word, time, text, one, close, timer, children }: NoticeStripProps) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.toastIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={styles.strip} data-strip="" data-tone={tone} data-region="" role={tone === 'error' ? 'alert' : 'status'} data-g="toast">
      <p className={styles.head}>
        {icon && <Icon name={icon} size={16} />}
        <b data-g="label">{word}</b>
        {time && <span className={styles.time}>{time}</span>}
      </p>
      {text && <p className={styles.text} data-g="text">{text}</p>}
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

/** While the last strip under root is kept for `leaveMs` with nothing more to say: toastOut shuts it toward the left over
 *  the end of that time. */
export function StripOut({ root, leaveMs }: { root: RefObject<Element | null>; leaveMs: number }) {
  const out = useGameClip(gameClips.toastOut, root);
  useEffect(() => {
    const t = setTimeout(() => void out.play(), Math.max(0, leaveMs - gameClips.toastOut.duration));
    return () => clearTimeout(t);
  }, [out, leaveMs]);
  return null;
}
