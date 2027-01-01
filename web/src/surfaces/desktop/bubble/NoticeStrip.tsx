import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { gameClips } from '../../../design/gameClips.generated';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { Icon, type IconName } from '../../../ui/Icon';
import { TimerLine } from './TimerLine';
import type { CollapseTimer } from './useCollapse';
import styles from './NoticeStrip.module.css';

/** The colour of a strip's kind: 任务蓝 a reminder, yellow a result, red a failure, 红点橙 usage and voice. */
export type NoticeTone = 'remind' | 'done' | 'error' | 'warn';

interface NoticeStripProps {
  tone: NoticeTone;
  /** Before the word: a line icon in the kind's colour, or a game sprite in white. */
  icon: IconName;
  /** The kind's word, in the head. */
  word: string;
  /** At the head's right: how long ago a reminder came, 刚刚 for a result. */
  time?: string | undefined;
  /** The first line, bold; three lines at most. */
  title: string;
  /** The second line, small and dimmer. */
  sub?: string | undefined;
  /** 新 after the word. */
  tag?: string | undefined;
  /** Its one action (打开, 查看详情), beside the words or, where they leave no room, under them. */
  one: ReactNode;
  /** ✕, at the head's right end. */
  close: ReactNode;
  /** Its time, a lap round the edge. */
  timer: CollapseTimer | null;
  /** What goes under the words: a download's progress and keys, and the bubble's notes. */
  children: ReactNode;
}

/** A system event beside her, in the desktop cards' frame; dark in both themes, so it reads on any desktop. */
export function NoticeStrip({ tone, icon: sprite, word, time, title, sub, tag, one, close, timer, children }: NoticeStripProps) {
  const ref = useRef<HTMLDivElement>(null);
  const entry = useGameClip(gameClips.toastIn, ref);
  // A hidden bubble shows only once it reports the strip: an entrance held on its first frame (0 wide) would keep it hidden.
  useEffect(() => {
    const shown = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', shown);
      void entry.play();
    };
    document.addEventListener('visibilitychange', shown);
    shown();
    return () => document.removeEventListener('visibilitychange', shown);
  }, [entry]);
  return (
    <div ref={ref} className={styles.strip} data-strip="" data-tone={tone} data-region="" data-theme="dark" role={tone === 'error' ? 'alert' : 'status'} data-g="toast">
      <div className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name={sprite} size={16} />
        </span>
        <b data-g="label">{word}</b>
        {tag && <i className={styles.tag}>{tag}</i>}
        {time && <span className={styles.time}>{time}</span>}
        {close && <span className={styles.close}>{close}</span>}
      </div>
      <div className={styles.body}>
        <div className={styles.words}>
          <p className={styles.text} data-g="text">{title}</p>
          {sub && <p className={styles.sub}>{sub}</p>}
          {children}
        </div>
        {one && <span className={styles.one}>{one}</span>}
      </div>
      {timer && <TimerLine timer={timer} radius={9} />}
    </div>
  );
}

/** While the last card under root is kept for `leaveMs` with nothing more to say, its way out over the end of that time: a strip
 *  shuts toward the left (toastOut), the talk window folds back, its words and keys flickering out (commOut). */
export function CardOut({ root, leaveMs }: { root: RefObject<Element | null>; leaveMs: number }) {
  const strip = useGameClip(gameClips.toastOut, root);
  const fold = useGameClip(gameClips.commOut, root);
  const words = useGameClip(gameClips.commWordsOut, root);
  useEffect(() => {
    const after = (ms: number, ...clips: { play(): Promise<void> }[]) => setTimeout(() => clips.forEach((c) => void c.play()), leaveMs - ms);
    const timers = [after(gameClips.toastOut.duration, strip), after(gameClips.commOut.duration, fold, words)];
    return () => timers.forEach(clearTimeout);
  }, [strip, fold, words, leaveMs]);
  return null;
}
