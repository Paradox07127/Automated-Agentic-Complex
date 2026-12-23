import type { ReactNode } from 'react';
import { SecHead } from '../SecHead';
import styles from './StatPanel.module.css';

/** 统计面板（简报 .y-p） */
export interface StatPanelProps {
  title: string;
  right?: ReactNode;
  nav?: string;
  className?: string;
  children: ReactNode;
}

export function StatPanel({ title, right, nav, className, children }: StatPanelProps) {
  return (
    <section className={className ? `${styles.panel} ${className}` : styles.panel} aria-label={title} data-theme="dark" data-stub="StatPanel" data-nav-target={nav}>
      <div className={styles.head}>
        <SecHead variant="panel" title={title} right={right} />
      </div>
      {children}
    </section>
  );
}
