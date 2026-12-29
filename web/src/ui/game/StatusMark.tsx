import type { ReactNode } from 'react';
import type { IconName } from '../Icon';
import { ICON_PATHS } from '../iconPaths';
import { KitGlyph, type KitGlyphName } from './KitGlyph';
import { capCount } from '../CountBadge';
import styles from './StatusMark.module.css';

/** 圆标里的形状 */
export type MarkShape =
  | 'waiting' | 'error' | 'reminder' | 'unread' | 'plug'
  | 'listening' | 'working' | 'watching'
  | 'thinking' | 'tidying' | 'assigning' | 'command' | 'file' | 'editing' | 'searching'
  | 'web' | 'recall' | 'hand' | 'pointer' | 'gesture' | 'outfit' | 'bookmark' | 'clock' | 'timer' | 'help' | 'settings' | 'addon'
  | 'job' | 'claude' | 'codex' | 'motion' | 'film' | 'shield' | 'download' | 'idea' | 'brief' | 'memory' | 'screen' | 'repeat' | 'dailies'
  | 'speaking' | 'cards' | 'tea' | 'book' | 'company' | 'seat' | 'walking';

/** A shape the pages draw too. */
const icon = (name: IconName) => <path d={ICON_PATHS[name]} fill="currentColor" fillRule="evenodd" stroke="none" />;

/** The status column's game sprites (board .d-ico) and their edge in px. */
const SPRITE = { waiting: ['mission', 18] } as const satisfies Partial<Record<MarkShape, readonly [KitGlyphName, number]>>;

// The other shapes, on a 24 grid.
const SHAPE: Record<Exclude<MarkShape, keyof typeof SPRITE>, ReactNode> = {
  error: icon('warn'),
  reminder: icon('bell'),
  unread: <path d="M4.5 4.5h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H12l-4.5 3.5v-3.5h-3a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM7 9.2h10M7 12.6h6" />,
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
  thinking: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="4.2" />,
  tidying: <path d="M4 6.5h16M7 12h10M10 17.5h4" />,
  assigning: <path d="M6 8v8M6 12h8.5a3 3 0 0 0 3-3V8M8 5.8a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 18.2a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM19.5 5.8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z" />,
  command: <path d="M4 6.5l5.5 5.5L4 17.5M12.5 18H20" />,
  file: <path d="M6 3.5h8l4.5 4.5v12.5H6zM13.5 3.5v5h5M9.2 12.5h6M9.2 16.3h6" />,
  editing: <path d="M4 20l1.1-4.6L16.2 4.3l3.5 3.5L8.6 18.9zM13.6 6.9l3.5 3.5" />,
  searching: icon('search'),
  web: <path d="M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0zM3.5 12h17M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5z" />,
  recall: <path d="M10.5 19.5H4.5v-15h12v5M8 8.5h5M19 16a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0zM18.1 18.4l2.6 2.6" />,
  hand: icon('hand'),
  pointer: <path d="M5.5 3.5l13 8-5.8 1.4-2.8 5.6zM13.5 14l4 5.5" />,
  gesture: icon('star'),
  outfit: <path d="M8.5 4L3 7.2l2 4 2.2-1V20h9.6v-9.8l2.2 1 2-4L15.5 4c-.6 1.6-1.8 2.4-3.5 2.4S9.1 5.6 8.5 4z" />,
  bookmark: <path d="M6.5 3.5h11v17L12 16.2l-5.5 4.3z" />,
  clock: icon('clock'),
  timer: <path d="M19.5 13.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0zM12 9.5v4M9.5 2.8h5M18 6.2l1.5 1.5" />,
  help: icon('help'),
  settings: icon('settings'),
  addon: <path d="M4 8h4.2a2.3 2.3 0 1 1 4.4 0H17v4.2a2.3 2.3 0 1 1 0 4.4V20.5H4z" />,
  job: <path d="M5 5h14v15.5H5zM9 3h6v4H9zM8.5 13.6l2.4 2.4 4.6-4.8" />,
  claude: icon('claudecode'),
  codex: icon('codex'),
  motion: <path d="M11.5 5a1.9 1.9 0 1 1-3.8 0 1.9 1.9 0 0 1 3.8 0zM9.6 9v5.5M4 10.5L9.6 9l5 2.6M9.6 14.5L6 20.5M9.6 14.5l4 6M18.5 3v5M16 5.5h5" />,
  film: <path d="M3.5 5.5h17v13h-17zM7.5 5.5v13M16.5 5.5v13M3.5 12h4M16.5 12h4" />,
  shield: icon('shield'),
  download: <path d="M12 3.5v11.5M7 10.5l5 5 5-5M4.5 20h15" />,
  idea: <path d="M9.5 17.5v-2.3a6 6 0 1 1 5 0v2.3zM10 20.8h4" />,
  brief: <path d="M4 4.5h13v15H6a2 2 0 0 1-2-2zM17 9h3v8.5a2 2 0 0 1-2 2h-1M7 8.5h7M7 12h7M7 15.5h4" />,
  memory: <path d="M3.5 4.5h17v4.5h-17zM5 9v10.5h14V9M9.5 12.8h5" />,
  screen: icon('monitor'),
  repeat: icon('sync'),
  dailies: <path d="M4 6h16v14.5H4zM4 10.5h16M8.5 3.5V8M15.5 3.5V8M8.6 15.3l2.4 2.4 4.4-4.6" />,
  speaking: icon('sound'),
  cards: <path d="M4 7.6l8.2-2.8 4.4 12.6-8.2 2.8zM14.5 5.2l5.6 1.4-2.6 10.6" />,
  tea: <path d="M4.5 9.5h12v5a4.5 4.5 0 0 1-4.5 4.5H9a4.5 4.5 0 0 1-4.5-4.5zM16.5 11h1.3a2.3 2.3 0 0 1 0 4.6h-1.4M8.3 3.5v2.8M12.7 3.5v2.8" />,
  book: <path d="M12 6.8C10 5.2 7 4.7 3.5 5v13.2c3.5-.3 6.5.2 8.5 1.8 2-1.6 5-2.1 8.5-1.8V5c-3.5-.3-6.5.2-8.5 1.8zM12 6.8V20" />,
  company: <path d="M11.7 8a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0zM3 19.5c0-3.4 2.4-5.3 5.5-5.3s5.5 1.9 5.5 5.3M15.2 5.6a2.7 2.7 0 1 1 .2 5.2M17 14.4c2.3.4 4 2.2 4 5.1" />,
  seat: <path d="M7 3.5v17M7 13.5h10.5v7M7 8.5h3" />,
  walking: <path d="M14.8 4.6a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0zM12.3 9l-1.1 5.6 3.6 2.2.9 4M11 15.2l-1.2 2.9-3 2.6M12.2 9l-3.6 1.8-.6 3M13 9.6l2 2.6 2.9.5" />,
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
  /** 她或某个功能正在干活：图形用任务蓝 */
  work?: boolean;
  /** 不给时只是状态，不是按钮 */
  onClick?: () => void;
}

export function StatusMark({ shape, label, cap, count, mirror, flash, work, onClick }: StatusMarkProps) {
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
    'data-work': work || undefined,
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
