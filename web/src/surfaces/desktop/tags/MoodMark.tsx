import type { CSSProperties, ReactNode } from 'react';
import i18next from '../../../i18n';
import styles from './MoodMark.module.css';
import mark from '../../../ui/game/StatusMark.module.css';

/** Her face at the top of the status column (MoodMark): her state first, else her body's activity and mood. */
export type MoodKey = 'thinking' | 'busy' | 'asleep' | 'low' | 'down' | 'normal' | 'pleased' | 'happy' | 'delighted' | 'lively' | 'lazy' | 'sad' | 'surprised' | 'sleepy';

/** 每种表情的一个词 */
const MOOD_KEY = {
  thinking: 'common:status.thinking',
  busy: 'game:mood.busy',
  asleep: 'game:mood.asleep',
  normal: 'game:mood.normal',
  happy: 'game:mood.happy',
  sad: 'game:mood.sad',
  surprised: 'game:mood.surprised',
  sleepy: 'game:mood.sleepy',
  low: 'game:mood.low',
  down: 'game:mood.down',
  pleased: 'game:mood.pleased',
  delighted: 'game:mood.delighted',
  lively: 'game:mood.lively',
  lazy: 'game:mood.lazy',
} as const satisfies Record<MoodKey, string>;
/** The mood's word in the current display language. */
export const moodWord = (mood: MoodKey) => i18next.t(MOOD_KEY[mood]);

// Features on a 32 grid: eyes at x 11 and 21, mouth around y 21; the accent marks sit top right.
const dots = (
  <>
    <circle cx="11" cy="14.5" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="21" cy="14.5" r="1.6" fill="currentColor" stroke="none" />
  </>
);

const FACE: Record<MoodKey, ReactNode> = {
  thinking: (
    <>
      <circle cx="12" cy="12.5" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="22" cy="12.5" r="1.6" fill="currentColor" stroke="none" />
      <path d="M13.5 21.5h5" />
      <circle data-tint="" cx="20" cy="7" r="1.2" stroke="none" />
      <circle data-tint="" cx="23.5" cy="7" r="1.2" stroke="none" />
      <circle data-tint="" cx="27" cy="7" r="1.2" stroke="none" />
    </>
  ),
  busy: (
    <>
      <path d="M8.5 11.5l4 1M23.5 11.5l-4 1" />
      <path d="M9.5 15h3M19.5 15h3" />
      <path d="M12.5 21.5h7" />
      <path data-tint="" d="M26.5 8q2.4 3.5 0 5-2.4-1.5 0-5z" strokeWidth="1.5" />
    </>
  ),
  asleep: (
    <>
      <path d="M8.5 14.5q2.5 2.4 5 0M18.5 14.5q2.5 2.4 5 0" />
      <path d="M14.5 21.5q1.5 1 3 0" />
      <path data-tint="" d="M20 7h3.5L20 11h3.5M24.5 5h2.3l-2.3 2.6h2.3" strokeWidth="1.5" />
    </>
  ),
  normal: (
    <>
      {dots}
      <path d="M12 21q4 1.8 8 0" />
    </>
  ),
  happy: (
    <>
      <path d="M8.5 15.5q2.5-3.6 5 0M18.5 15.5q2.5-3.6 5 0" />
      <path d="M10.5 19.5q5.5 6 11 0" />
    </>
  ),
  sad: (
    <>
      <path d="M8.5 11.5l4-1.6M23.5 11.5l-4-1.6" />
      {dots}
      <path d="M12 23.5q4-3.6 8 0" />
    </>
  ),
  surprised: (
    <>
      <path d="M8.5 9.5q2.5-2 5 0M18.5 9.5q2.5-2 5 0" />
      <circle cx="11" cy="14.5" r="2.1" />
      <circle cx="21" cy="14.5" r="2.1" />
      <circle cx="16" cy="22" r="2.2" />
    </>
  ),
  sleepy: (
    <>
      <path d="M8.5 14h5M18.5 14h5" />
      <path d="M9.5 14q1.5 2 3 0M19.5 14q1.5 2 3 0" />
      <path d="M13 21.5q3 1.2 6 0" />
    </>
  ),
  low: (
    <>
      <path d="M8.5 11l4 1M23.5 11l-4 1" />
      <path d="M9.5 16q1.5 1 3 0M19.5 16q1.5 1 3 0" />
      <path d="M12.5 22.5q1.75-1 3.5 0t3.5 0" />
    </>
  ),
  down: (
    <>
      {dots}
      <path d="M12.5 22.5q3.5-2 7 0" />
    </>
  ),
  pleased: (
    <>
      <path d="M8.5 14q2.5 2.4 5 0M18.5 14q2.5 2.4 5 0" />
      <path d="M12 20.5q4 2.8 8 0" />
      <path data-tint="" d="M7 18.5h2.5M22.5 18.5h2.5" strokeWidth="1.5" />
    </>
  ),
  delighted: (
    <>
      <path d="M8.5 14.5q2.5-3.6 5 0M18.5 14.5q2.5-3.6 5 0" />
      <path d="M10.5 18.5h11q-1 6-5.5 6t-5.5-6z" />
    </>
  ),
  lively: (
    <>
      <path data-tint="" d="M11 11v6M8 14h6M21 11v6M18 14h6" strokeWidth="1.5" />
      <path d="M10.5 20q5.5 5 11 0" />
    </>
  ),
  lazy: (
    <>
      <path d="M8.5 14h5M18.5 14h5" />
      <path d="M13.5 21.5l5 -1" />
    </>
  ),
};

/** 状态表情 */
export interface MoodMarkProps {
  mood: MoodKey;
  label: string;
  /** 不给时只是状态，不是按钮 */
  onClick?: () => void;
}

/** The lines drawn for a mood without the game's art. */
export function MoodLines({ mood, size }: { mood: MoodKey; size: number }) {
  return (
    <svg className={styles.lines} width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {FACE[mood]}
    </svg>
  );
}

export function MoodMark({ mood, label, onClick }: MoodMarkProps) {
  const props = { className: `${mark.mark} ${mark.disc}`, 'data-stub': 'MoodMark', 'aria-label': label };
  const face = (
    <span key={mood} className={styles.face} style={{ '--mm-img': `url('/game-ui/mood/mark-${mood}.png')` } as CSSProperties} aria-hidden="true">
      <MoodLines mood={mood} size={30} />
    </span>
  );
  return onClick ? <button type="button" {...props} onClick={onClick}>{face}</button> : <span role="img" {...props}>{face}</span>;
}
