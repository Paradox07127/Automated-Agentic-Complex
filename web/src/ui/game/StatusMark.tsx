import type { ReactNode } from 'react';
import type { IconName } from '../Icon';
import { ICON_PATHS } from '../iconPaths';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import { capCount } from '../CountBadge';
import styles from './StatusMark.module.css';

/** 圆标里的形状 */
export type MarkShape =
  | 'waiting' | 'error' | 'reminder' | 'unread' | 'report' | 'morning' | 'birthday' | 'plug'
  | 'listening' | 'working' | 'watching';

/** A shape the pages draw too. */
const icon = (name: IconName) => <path d={ICON_PATHS[name]} fill="currentColor" stroke="none" />;

/** The status column's game sprites (board .d-ico) and their edge in px. */
const SPRITE = { waiting: ['mission', 18] } as const satisfies Partial<Record<MarkShape, readonly [KitGlyphName, number]>>;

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
};

/** 状态圆标（游戏主界面右上图标列 bg_blackbtn + StateNode 胶囊） */
export interface StatusMarkProps {
  shape: MarkShape;
  label: string;
  /** 胶囊里的字；不给不画胶囊 */
  cap?: string;
  count?: number;
  mirror?: boolean;
  flash?: boolean;
  /** 不给时只是状态，不是按钮 */
  onClick?: () => void;
}

export function StatusMark({ shape, label, cap, count, mirror, flash, onClick }: StatusMarkProps) {
  const body = (
    <>
      <span className={styles.disc}>
        {shape === 'waiting' ? (
          <KitGlyph name={SPRITE[shape][0]} size={SPRITE[shape][1]} />
        ) : (
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-shape={shape} data-spin={shape === 'working' ? '' : undefined}
            fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {SHAPE[shape]}
          </svg>
        )}
        {count != null && count > 0 && (
          <span className={styles.badge} aria-hidden="true">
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
