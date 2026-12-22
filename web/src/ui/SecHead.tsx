import type { KeyboardEvent, ReactNode } from 'react';
import { MicroLabel } from './game/Marks';
import { InfoTip } from './InfoTip';
import styles from './SecHead.module.css';

/** 分组标题：黄竖条、标题、[n] 计数，其后一条通栏细线，右端操作、微型英文和一段刻线收尾。要折叠时用 Fold 的 head 变体。 */
export interface SecHeadProps {
  /** 标题 */
  title: string;
  /** 编号，例如 01（装饰，读屏跳过） */
  no?: string;
  /** 计数 */
  count?: number | string;
  /** 标题后紧跟的 ⓘ 说明（InfoTip 只收文字） */
  info?: string;
  /** 字色：white 白字（默认），yellow 黄字（设置页分组），ink 纸面上的墨色 */
  hue?: 'yellow' | 'white' | 'ink';
  /** 右侧操作 */
  right?: ReactNode;
  /** 右端的微型英文（装饰，读屏跳过） */
  micro?: string;
  /** 诊断页分组头，默认 band；diag 外观相同。panel：角色面板里的小节头（.cr-hd），30 高、竖条左 2、标题左 14，计数 12 px 不带括号，没有尾部刻线 */
  variant?: 'band' | 'diag' | 'panel';
  /** 标题右侧的通栏细线，默认 true；Fold 的 rule 传到这里 */
  rule?: boolean;
  /** Fold 的 head 变体填它：标题成了开合键 */
  fold?: SecHeadFold | undefined;
}

interface SecHeadFold {
  open: boolean;
  bodyId: string;
  /** Fold 的旋转箭头 */
  chev: ReactNode;
  /** 收起时标题后的一行摘要 */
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
  const bracket = variant !== 'panel';
  const counter = count != null && (
    <span className={styles.count}>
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
              <span ref={(el) => void (el && (el.title = el.textContent ?? ''))} className={styles.summary}>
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
          <h3 className={styles.title}>{title}</h3>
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
