import type { ReactNode } from 'react';
import type { IconName } from '../Icon';
import { ICON_PATHS } from '../iconPaths';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import { capCount } from '../CountBadge';
import styles from './StatusMark.module.css';

/** 圆标里的形状 */
export type MarkShape =
  | 'waiting' | 'error' | 'reminder' | 'unread' | 'report' | 'morning' | 'birthday' | 'plug'
  | 'quiet' | 'muted' | 'listening' | 'working' | 'watching' | 'focus' | 'background' | 'load' | 'done';

/** A shape the pages draw too. */
const icon = (name: IconName) => <path d={ICON_PATHS[name]} fill="currentColor" stroke="none" />;

/** The status column's game sprites (board .d-ico) and their edge in px. */
const SPRITE = { waiting: ['mission', 18], quiet: ['icon_hide', 20], muted: ['icon_profile_voice', 18] } as const satisfies Partial<Record<MarkShape, readonly [KitGlyphName, number]>>;

// The other shapes, on a 24 grid.
const SHAPE: Record<Exclude<MarkShape, keyof typeof SPRITE>, ReactNode> = {
  error: icon('warn'),
  reminder: icon('bell'),
  unread: <path d="M4.5 4.5h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H12l-4.5 3.5v-3.5h-3a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM7 9.2h10M7 12.6h6" />,
  report: (
    <>
      <path d="M5.5 2.5h13v19h-13z" />
      <path d="M8.5 6.5h7M8.5 9.5h4.5M9 18.5v-3M12 18.5v-5M15 18.5v-2" />
    </>
  ),
  morning: icon('sun'),
  birthday: icon('redeem'),
  plug: <path data-plug="" d="M7.5 3.5v4.5M13.5 3.5v4.5M5 8h11v3.8a5.5 5.5 0 0 1-11 0zM10.5 17.3v2.2a2 2 0 0 0 2 2h7" />,
  listening: (
    <>
      {icon('mic')}
      <circle data-dot="" cx="19.5" cy="4.5" r="2.6" stroke="none" />
    </>
  ),
  working: (
    <>
      <circle cx="12" cy="12" r="8" opacity="0.3" />
      <path d="M12 4a8 8 0 0 1 8 8" />
    </>
  ),
  watching: icon('eye'),
  focus: (
    <>
      <circle cx="12" cy="13.5" r="7.5" />
      <path d="M12 13.5V9.5M9.5 2.5h5M12 2.5v3.5M18.3 6.8l1.6-1.6" />
    </>
  ),
  background: <path d="M12 3.5 21 8l-9 4.5L3 8zM3 12l9 4.5 9-4.5M3 16l9 4.5 9-4.5" />,
  load: (
    <>
      <path d="M4.6 18.3A8.5 8.5 0 1 1 19.4 18.3" />
      <path d="M17.5 7.5A8.5 8.5 0 0 1 20.4 15.5" strokeWidth="3" />
      <path d="M12 14 16.6 10.1" />
      <circle cx="12" cy="14" r="1.8" fill="currentColor" stroke="none" />
    </>
  ),
  done: icon('check'),
};

/** 状态圆标（游戏主界面右上图标列 bg_blackbtn + StateNode 胶囊） */
export interface StatusMarkProps {
  shape: MarkShape;
  label: string;
  state?: boolean;
  /** 胶囊里的字；不给不画胶囊 */
  cap?: string;
  count?: number;
  mirror?: boolean;
  flash?: boolean;
  /** 不给时只是状态，不是按钮 */
  onClick?: () => void;
}

export function StatusMark({ shape, label, state, cap, count, mirror, flash, onClick }: StatusMarkProps) {
  const body = (
    <>
      <span className={styles.disc}>
        {shape === 'waiting' || shape === 'quiet' || shape === 'muted' ? (
          <KitGlyph name={SPRITE[shape][0]} size={SPRITE[shape][1]} />
        ) : (
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-shape={shape} data-spin={shape === 'working' ? '' : undefined}
            fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {SHAPE[shape]}
          </svg>
        )}
        {count != null && count > 0 && (
          <span className={state ? styles.note : styles.badge} aria-hidden="true">
            {capCount(count)}
          </span>
        )}
      </span>
      {cap && (
        <span className={styles.cap} aria-hidden="true">
          {cap}
        </span>
      )}
    </>
  );
  const props = {
    className: styles.mark,
    'data-stub': 'StatusMark',
    'data-shape': shape,
    'data-mirror': mirror || undefined,
    'data-flash': flash || undefined,
    'aria-label': label,
  };
  return onClick ? (
    <button type="button" {...props} onClick={onClick}>
      {body}
    </button>
  ) : (
    <span role="img" {...props}>
      {body}
    </span>
  );
}
