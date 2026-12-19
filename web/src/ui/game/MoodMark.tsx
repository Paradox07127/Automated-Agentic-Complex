import type { ReactNode } from 'react';
import i18next from '../../i18n';
import styles from './MoodMark.module.css';

/** Her face at the top of the status column (MoodMark): her state first, else her body's activity and mood. */
export type MoodKey = 'troubled' | 'asking' | 'thinking' | 'busy' | 'asleep' | 'normal' | 'happy' | 'sad' | 'surprised' | 'sleepy' | 'low';

/** 每种表情的一个词：悬停提示和读屏名称 */
const MOOD_KEY = {
  troubled: 'game:mood.troubled',
  asking: 'game:mood.asking',
  thinking: 'common:status.thinking',
  busy: 'game:mood.busy',
  asleep: 'game:mood.asleep',
  normal: 'game:mood.normal',
  happy: 'game:mood.happy',
  sad: 'game:mood.sad',
  surprised: 'game:mood.surprised',
  sleepy: 'game:mood.sleepy',
  low: 'game:mood.low',
} as const satisfies Record<MoodKey, string>;
// Getters: each read gives the word in the current display language.
export const MOOD_WORD: Readonly<Record<MoodKey, string>> = Object.defineProperties(
  {} as Record<MoodKey, string>,
  Object.fromEntries((Object.keys(MOOD_KEY) as MoodKey[]).map((k) => [k, { get: () => i18next.t(MOOD_KEY[k]), enumerable: true }])),
);

// Features on a 32 grid: eyes at x 11 and 21, mouth around y 21; the accent marks sit top right.
const dots = (
  <>
    <circle cx="11" cy="14.5" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="21" cy="14.5" r="1.6" fill="currentColor" stroke="none" />
  </>
);

const FACE: Record<MoodKey, ReactNode> = {
  troubled: (
    <>
      <path d="M8 10.5l4.5 2M23 11l-4 1.6" />
      {dots}
      <path d="M11 22.5q1.25-1.6 2.5 0t2.5 0 2.5 0 2.5 0" />
      <path data-tint="red" d="M22.4 5.7q1.3 0 1.3-1.3M26.3 4.4q0 1.3 1.3 1.3M27.6 8.3q-1.3 0-1.3 1.3M23.7 9.6q0-1.3-1.3-1.3" strokeWidth="1.6" />
    </>
  ),
  asking: (
    <>
      <path d="M8.5 11l4-.8" />
      {dots}
      <path d="M13 21.5h5" />
      <path data-tint="orange" d="M23 6.3a2.4 2.4 0 1 1 3.1 2.3c-.7.3-1 .8-1 1.5v.6" strokeWidth="1.8" />
      <circle data-tint="orange" cx="25.1" cy="13.6" r="1.1" stroke="none" />
    </>
  ),
  thinking: (
    <>
      <circle cx="12" cy="12.5" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="22" cy="12.5" r="1.6" fill="currentColor" stroke="none" />
      <path d="M13.5 21.5h5" />
      <circle data-tint="blue" cx="20" cy="7" r="1.2" stroke="none" />
      <circle data-tint="blue" cx="23.5" cy="7" r="1.2" stroke="none" />
      <circle data-tint="blue" cx="27" cy="7" r="1.2" stroke="none" />
    </>
  ),
  busy: (
    <>
      <path d="M8.5 11.5l4 1M23.5 11.5l-4 1" />
      <path d="M9.5 15h3M19.5 15h3" />
      <path d="M12.5 21.5h7" />
      <path data-tint="blue" d="M26.5 8q2.4 3.5 0 5-2.4-1.5 0-5z" strokeWidth="1.5" />
    </>
  ),
  asleep: (
    <>
      <path d="M8.5 14.5q2.5 2.4 5 0M18.5 14.5q2.5 2.4 5 0" />
      <path d="M14.5 21.5q1.5 1 3 0" />
      <path data-tint="blue" d="M20 7h3.5L20 11h3.5M24.5 5h2.3l-2.3 2.6h2.3" strokeWidth="1.5" />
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
};

/** 状态表情：34 圆底（同状态圆标的底、白描边和影），里面自画线描小脸，白线 2 px，重点色只用游戏色。她头旁状态列最上面一格。换表情时脸淡入，外圈不动。 */
export interface MoodMarkProps {
  mood: MoodKey;
  /** 读屏名称；不给用表情词 */
  label?: string;
}

export function MoodMark({ mood, label }: MoodMarkProps) {
  return (
    <span className={styles.mood} data-stub="MoodMark" data-depth="" role="img" aria-label={label ?? MOOD_WORD[mood]}>
      <svg key={mood} className={styles.face} width="30" height="30" viewBox="0 0 32 32" aria-hidden="true" focusable="false" data-mood={mood}
        fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {FACE[mood]}
      </svg>
    </span>
  );
}
