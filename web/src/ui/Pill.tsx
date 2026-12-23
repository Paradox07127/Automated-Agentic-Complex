import type { ReactNode } from 'react';
import styles from './Pill.module.css';

export interface PillProps {
  tone?: 'paper' | 'mission' | 'neutral' | 'success' | 'attention' | 'accent' | 'warn' | 'danger' | 'info' | 'made';
  size?: 'md' | 'lg';
  dashed?: boolean;
  title?: string;
  children: ReactNode;
}

/** The capsule hue of each tone; StatusTag maps its states onto the same five. */
const PILL_HUE = {
  paper: 'grey',
  neutral: 'grey',
  success: 'grey',
  mission: 'blue',
  info: 'blue',
  attention: 'yellow',
  accent: 'yellow',
  warn: 'orange',
  danger: 'red',
  made: 'green',
} as const satisfies Record<NonNullable<PillProps['tone']>, string>;

export function Pill({ tone = 'paper', size = 'md', dashed, title, children }: PillProps) {
  return (
    <span
      className={styles.pill}
      data-stub="Pill"
      data-tone={tone}
      data-hue={PILL_HUE[tone]}
      data-line={tone === 'accent' || undefined}
      data-size={size}
      data-dashed={dashed || undefined}
      title={title}
    >
      {children}
    </span>
  );
}
