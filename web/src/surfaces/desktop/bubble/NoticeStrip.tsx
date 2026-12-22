import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { gameClips } from '../../../design/gameClips.generated';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { isKitGlyph, KitGlyph, type KitGlyphName } from '../../../ui/game/KitGlyph';
import { Icon, type IconName } from '../../../ui/Icon';
import { TimerLine } from './TimerLine';
import type { CollapseTimer } from './useCollapse';
import styles from './NoticeStrip.module.css';

/** The colour of a strip's kind: 任务蓝 a reminder, yellow a result, red a failure, 红点橙 usage and voice. */
export type NoticeTone = 'remind' | 'done' | 'error' | 'warn';

export interface NoticeStripProps {
  tone: NoticeTone;
  /** On the tile: a line icon in the kind's colour, or a game sprite in white; a reminder's is the notice bell sprite. */
  icon?: IconName | KitGlyphName | undefined;
  /** The kind's word, under the plate. */
  word: string;
  /** After the word: how long ago a reminder came, 刚刚 for a result. */
  time?: string | undefined;
  /** The first line, bold; three lines at most. */
  title?: string;
  /** The second line, small and dimmer. */
  sub?: string | undefined;
  /** 新 on the plate's top right. */
  tag?: string | undefined;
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
 * A system event beside her (the game's pickup toast): the kind's icon on a dark tile at the left,
 * the bold line, a small dim line and its one action beside it on a dark plate that fades toward the right, and under it
 * the kind's word and time on an underline; a 2 px time line along the plate's foot. Dark in both themes, so it reads on any desktop. It
 * opens sideways from the left as the game's toast does (the strip widens, then the text and the word flicker on).
 */
export function NoticeStrip({ tone, icon, word, time, title, sub, tag, one, close, timer, children }: NoticeStripProps) {
  const ref = useRef<HTMLDivElement>(null);
  const sprite = icon ?? 'ui_main_menu_notice_btn';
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
      <span className={styles.tile} aria-hidden="true" data-sprite={isKitGlyph(sprite) || undefined}>
        {isKitGlyph(sprite) ? <KitGlyph name={sprite} size={31} /> : <Icon name={sprite} size={24} />}
      </span>
      <div className={styles.body}>
        {title && <p className={styles.text} data-g="text">{title}</p>}
        {sub && <p className={styles.sub}>{sub}</p>}
        {children}
      </div>
      <div className={styles.foot}>
        <b data-g="label">{word}</b>
        {time && <span className={styles.time}>{time}</span>}
        {one && <span className={styles.one}>{one}</span>}
      </div>
      {timer && <TimerLine key={timer.key} timer={timer} className={styles.timer} />}
      {tag && <i className={styles.tag}>{tag}</i>}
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
