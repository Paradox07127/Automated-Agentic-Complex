import type { HTMLAttributes, ReactNode } from 'react';
import type { VisualStateKey } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { Icon, type IconName } from '../../ui';
import { MicroLabel, StatusLamp } from '../../ui/game';
import styles from './DeviceRow.module.css';

/** 行右端的去处 */
interface DeviceRowGo {
  label: string;
  external?: boolean;
  onClick: () => void;
}

/** 设备行（游戏生产统计行） */
export interface DeviceRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'> {
  icon: IconName;
  name: string;
  sub?: ReactNode;
  state: VisualStateKey;
  stateLabel?: string;
  why?: ReactNode;
  /** 原因右边的曲线 */
  chart?: ReactNode;
  actions?: ReactNode;
  /** 读数块：ReadTick ×1–2；没有时写 `micro` */
  reads?: ReactNode;
  micro?: string;
  go?: DeviceRowGo;
  child?: 'mid' | 'last';
  dim?: boolean;
  highlight?: boolean;
}

export function DeviceRow({ icon, name, sub, state, stateLabel, why, chart, actions, reads, micro, go, child, dim, highlight, ...rest }: DeviceRowProps) {
  const tone = stateVisual(state).tone;
  return (
    <div
      {...rest}
      className={styles.device}
      data-stub="DeviceRow"
      data-tone={tone}
      data-child={child}
      data-chart={chart != null || undefined}
      data-dim={dim || undefined}
      data-hl={highlight || undefined}
    >
      <div className={styles.plate}>
        <span className={styles.glyph} aria-hidden="true">
          <Icon name={icon} size={20} />
        </span>
        <b className={styles.name} title={name}>{name}</b>
        {sub != null && <small className={styles.sub}>{sub}</small>}
        <i className={styles.bar} aria-hidden="true" />
      </div>
      <div className={styles.mid}>
        <StatusLamp state={state} label={stateLabel} />
        {why != null && (
          <span className={styles.why} title={typeof why === 'string' ? why : undefined}>
            {why}
          </span>
        )}
      </div>
      {chart != null && <div className={styles.chart}>{chart}</div>}
      <div className={styles.acts}>{actions}</div>
      <div className={styles.reads}>{reads ?? (micro && <MicroLabel>{micro}</MicroLabel>)}</div>
      <div className={styles.goCell}>
        {go && (
          <button type="button" className={styles.go} aria-label={go.label} title={go.label} onClick={go.onClick}>
            <Icon name={go.external ? 'ext' : 'chev'} size={go.external ? 14 : 12} />
          </button>
        )}
      </div>
    </div>
  );
}
