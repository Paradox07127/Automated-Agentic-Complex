import type { KeyboardEvent, ReactNode } from 'react';
import { DevMark } from './DevMark';
import { MicroLabel } from './game/Marks';
import { InfoTip } from './InfoTip';
import styles from './SecHead.module.css';

/** 分组标题：黄竖条、标题、[n] 计数，有语义时一个方形状态点，其后一条通栏细线，右端操作、微型英文和一段刻线收尾。要折叠时用 Fold 的 head 变体。 */
export interface SecHeadProps {
  /** 标题 */
  title: string;
  /** 标题前的图标位（一个 Icon 或自画的小图） */
  lead?: ReactNode;
  /** 编号，例如 01（装饰，读屏跳过） */
  no?: string;
  /** 计数 */
  count?: number | string;
  /** 计数的写法：bracket 带方括号 [n]（默认），plain 只写数 */
  countStyle?: 'bracket' | 'plain';
  /** 标题后紧跟的 ⓘ 说明（InfoTip 只收文字） */
  info?: string;
  /** 开发者项：标题旁一个 DEV 标 */
  dev?: boolean;
  /** 字色：white 白字（默认），yellow 黄字（设置页分组），ink 纸面上的墨色 */
  hue?: 'yellow' | 'white' | 'ink';
  /** 状态点的语义色，默认 none（不画点） */
  tone?: 'waiting' | 'running' | 'failed' | 'ok' | 'none';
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

export function SecHead({ title, lead, no, count, countStyle = 'bracket', info, dev, hue = 'white', tone = 'none', right, micro, variant = 'band', rule = true, fold }: SecHeadProps) {
  const pre = (
    <>
      <i className={styles.bar} aria-hidden="true" />
      {no && (
        <span className={styles.no} aria-hidden="true">
          {no}
        </span>
      )}
      {tone !== 'none' && <span className={styles.dot} data-dot={tone} />}
      {lead != null && <span className={styles.lead}>{lead}</span>}
    </>
  );
  const bracket = countStyle === 'bracket' && variant !== 'panel';
  const counter = count != null && (
    <span className={styles.count}>
      {bracket && <span aria-hidden="true">[</span>}
      {count}
      {bracket && <span aria-hidden="true">]</span>}
    </span>
  );
  const tip = info != null && <InfoTip>{info}</InfoTip>;
  const devMark = dev && <DevMark />;
  return (
    <div className={styles.head} data-stub="SecHead" data-hue={hue} data-tone={tone} data-variant={variant} data-fold={fold ? '' : undefined} data-rule={rule ? undefined : 'off'}>
      {fold ? (
        <h3 className={styles.title}>
          <button type="button" className={styles.toggle} aria-expanded={fold.open} aria-controls={fold.open ? fold.bodyId : undefined} onClick={fold.onToggle} onKeyDown={fold.onKeyDown}>
            {fold.chev}
            {pre}
            <span>{title}</span>
            {devMark}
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
          {devMark}
          {counter}
        </>
      )}
      <span className={styles.right}>{right}</span>
      {micro && <MicroLabel>{micro}</MicroLabel>}
      {rule && variant !== 'panel' && <i className={styles.end} aria-hidden="true" />}
    </div>
  );
}
