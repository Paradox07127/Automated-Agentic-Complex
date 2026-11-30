import { useEffect, useRef } from 'react';
import { fxCalm, tokenMs } from '../fx/motion';
import styles from './LoadBar.module.css';

/** 载入条：一条细长的灰色进度线，上方左端写角色名，右端「正在载入」和百分比；两端各一道细竖刻度。port 款是额度计量条：4 px 底线、两端 6 px 端口圆点、斜纹填充，满额变缺电橙，不写字。只是读数，不接点击。 */
export interface LoadBarProps {
  /** 已完成的份额 0–1 */
  fraction: number;
  /** 角色名，写在进度线左上；没有时不写 */
  name?: string | undefined;
  /** port：额度计量条 */
  variant?: 'load' | 'port';
  /** port 款的读屏名称（「截图额度」） */
  label?: string;
  /** 阈值（0–1）：条上各画一道细刻度 */
  thresholds?: readonly number[];
  /** load 款不知道进度：不写百分比，填充来回扫；减少动态效果时不动 */
  indeterminate?: boolean;
  /** 不给时随主题（深色主题和深色画框里用浅色）；dark：固定浅色字线，放在深色画框上；light：固定深色字线 */
  tone?: 'light' | 'dark';
  /** load 款到 100% 后（带 `data-done`），黄色扫过一次（`--ef-dur-g-complete`，减少动效时不等）后调用一次；父组件在这之后卸载载入条。份额在扫完前回落则不调用。 */
  onDone?: () => void;
  /** load 款只画线：不写角色名、「正在载入」和百分比（卡片里已有自己的标题和读数时用） */
  bare?: boolean;
}

export function LoadBar({ fraction, name, variant = 'load', label, thresholds = [], indeterminate, tone, onDone, bare }: LoadBarProps) {
  const dark = tone === 'dark' || undefined;
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  const done = variant === 'load' && !indeterminate && pct >= 100;
  const barRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    const el = barRef.current;
    if (!done || !el) return;
    const t = setTimeout(() => doneRef.current?.(), fxCalm() ? 0 : tokenMs(el, 'dur-g-complete', 417));
    return () => clearTimeout(t);
  }, [done]);
  const ticks = thresholds.map((t) => (
    <i key={t} className={styles.threshold} data-threshold="" style={{ left: `${Math.round(Math.min(1, Math.max(0, t)) * 100)}%` }} />
  ));
  if (variant === 'port')
    return (
      <span className={styles.port} data-stub="LoadBar" data-tone={dark && 'dark'} data-full={pct >= 100 || undefined} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <i className={styles.portFill} style={{ width: `${pct}%` }} />
        {ticks}
      </span>
    );
  return (
    <div ref={barRef} className={styles.bar} data-stub="LoadBar" data-tone={tone} data-indeterminate={indeterminate || undefined} data-done={done || undefined} role="progressbar" aria-label={name ? `正在载入 ${name}` : '正在载入'}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={indeterminate ? undefined : pct}>
      {!bare && (
        <div className={styles.text}>
          {name && <b className={styles.name}>{name}</b>}
          <span className={styles.state}>正在载入</span>
          {!indeterminate && <span className={styles.pct}>{pct}%</span>}
        </div>
      )}
      <span className={styles.track}>
        <span className={styles.fill} data-fill="" style={indeterminate ? undefined : { width: `${pct}%` }} />
        {ticks}
      </span>
    </div>
  );
}

export const LoadBarDemos: Array<{ name: string; props: LoadBarProps }> = [
  { name: 'start', props: { fraction: 0, name: '示例乙' } },
  { name: 'half', props: { fraction: 0.56, name: '示例乙' } },
  { name: 'no-name', props: { fraction: 0.85 } },
  { name: 'dark', props: { fraction: 0.56, name: '示例乙', tone: 'dark', thresholds: [0.8] } },
  { name: 'port', props: { fraction: 12 / 40, variant: 'port', label: '截图额度' } },
  { name: 'port-full', props: { fraction: 1, variant: 'port', label: '截图额度' } },
  { name: 'port-dark', props: { fraction: 12 / 40, variant: 'port', label: '截图额度', tone: 'dark', thresholds: [0.75] } },
];
