import type { KeyboardEvent, ReactNode } from 'react';
import { MicroLabel } from './game/Marks';
import { InfoTip } from './InfoTip';
import styles from './SecHead.module.css';

export interface SecHeadProps {
  title: string;
  no?: string;
  count?: number | string;
  info?: string;
  hue?: 'yellow' | 'white' | 'ink';
  right?: ReactNode;
  micro?: string;
  /** 诊断页分组头，默认 band。panel：角色面板里的小节头（.cr-hd），30 高、竖条左 2、标题左 14，计数 12 px 不带括号，没有尾部刻线。mission：任务列表的分组头（.g-sec.w），竖条左 4、标题左 14，计数是一块深底 */
  variant?: 'band' | 'panel' | 'mission';
  rule?: boolean;
  fold?: SecHeadFold | undefined;
}

interface SecHeadFold {
  open: boolean;
  bodyId: string;
  chev: ReactNode;
  summary?: ReactNode;
  onToggle: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}

export function SecHead({ title, no, count, info, hue = 'white', right, micro, variant = 'band', rule = true, fold }: SecHeadProps) {
  const pre = (
    <>
      <i className={styles.bar} aria-hidden="true" />
      {no && (
        <span className={styles.no} aria-hidden="true">
          {no}
        </span>
      )}
    </>
  );
  const bracket = variant === 'band';
  // A chapter of the task list is read with its count.
  const counted = (variant === 'mission' && count != null) || undefined;
  const counter = count != null && (
    <span className={styles.count} aria-hidden={counted}>
      {bracket && <span aria-hidden="true">[</span>}
      {count}
      {bracket && <span aria-hidden="true">]</span>}
    </span>
  );
  const tip = info != null && <InfoTip>{info}</InfoTip>;
  return (
    <div className={styles.head} data-stub="SecHead" data-hue={hue} data-variant={variant} data-fold={fold ? '' : undefined} data-rule={rule ? undefined : 'off'}>
      {fold ? (
        <h3 className={styles.title}>
          <button type="button" className={styles.toggle} aria-expanded={fold.open} aria-controls={fold.open ? fold.bodyId : undefined} onClick={fold.onToggle} onKeyDown={fold.onKeyDown}>
            {fold.chev}
            {pre}
            <span className={styles.name}>{title}</span>
            {counter}
            {fold.summary != null && (
              // The summary may hold markup (a time in .num); its tooltip is its text.
              <span ref={(el) => void (el && (el.title = el.textContent))} className={styles.summary}>
                {fold.summary}
              </span>
            )}
          </button>
          {/* A button cannot sit inside the toggle, so the ⓘ follows it. */}
          {tip}
        </h3>
      ) : (
        <>
          {pre}
          <h3 className={styles.title} aria-label={counted && `${title} ${count}`}>
            {title}
          </h3>
          {tip}
          {counter}
        </>
      )}
      <span className={styles.right}>{right}</span>
      {micro && <MicroLabel>{micro}</MicroLabel>}
      {rule && variant !== 'panel' && <i className={styles.end} aria-hidden="true" />}
    </div>
  );
}
