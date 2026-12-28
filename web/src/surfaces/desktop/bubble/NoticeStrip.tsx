import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { gameClips } from '../../../design/gameClips.generated';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { isKitGlyph, KitGlyph, type KitGlyphName } from '../../../ui/game/KitGlyph';
import { Icon, type IconName } from '../../../ui/Icon';
import { TimerLine } from './TimerLine';
import type { CollapseTimer } from './useCollapse';
import styles from './NoticeStrip.module.css';
import foot from './TimerLine.module.css';

/** The colour of a strip's kind: 任务蓝 a reminder, yellow a result, red a failure, 红点橙 usage and voice. */
export type NoticeTone = 'remind' | 'done' | 'error' | 'warn';

interface NoticeStripProps {
  tone: NoticeTone;
  /** Before the word: a line icon in the kind's colour, or a game sprite in white. */
  icon: IconName | KitGlyphName;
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
  /** ✕, on the top right corner, on hover only; always on a due reminder, which has no time of its own. */
  close: ReactNode;
  /** The time line along the bottom. */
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
    <div ref={ref} className={styles.strip} data-strip="" data-tone={tone} data-peek="" data-open={tone === 'remind' ? '' : undefined} data-region="" data-theme="dark" role={tone === 'error' ? 'alert' : 'status'} data-g="toast">
      <div className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          {isKitGlyph(sprite) ? <KitGlyph name={sprite} size={20} /> : <Icon name={sprite} size={16} />}
        </span>
        <b data-g="label">{word}</b>
        {tag && <i className={styles.tag}>{tag}</i>}
        {time && <span className={styles.time}>{time}</span>}
      </div>
      <div className={styles.body}>
        <div className={styles.words}>
          <p className={styles.text} data-g="text">{title}</p>
          {sub && <p className={styles.sub}>{sub}</p>}
          {children}
        </div>
        {one && <span className={styles.one}>{one}</span>}
      </div>
      {timer && <TimerLine timer={timer} className={styles.timer} />}
      {close && <div className={foot.corner}>{close}</div>}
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
