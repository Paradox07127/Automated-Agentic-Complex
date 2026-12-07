import { useTranslation } from 'react-i18next';
import '../i18n';
import type { PlanStep, StepStatus } from '../domain';
import { stateVisual } from '../domain';
import common from './chart.module.css';
import styles from './SegMeter.module.css';

/** 分格计量：已完成填墨，当前格墨描边，等你格黄块 ◆，失败格黄块加墨框；主窗口 >16 格改连续条，桌面 >12 格只写分数；旁边必写「3/5」。 */
export interface SegMeterProps {
  /** 步骤（text + status） */
  steps: PlanStep[];
  /** 类别（角色任务 mission、智能体 neutral）；只写进 data-category，格子颜色只表示状态 */
  category?: 'mission' | 'neutral';
  /** 格 6 / 4 / 6 px；desk 上限 12 格，默认 main */
  size?: 'main' | 'mini' | 'desk';
  /** 只有快照：unknown 全画空格并标「重连后显示步骤」，complete 全满 */
  snapshot?: 'unknown' | 'complete';
  /** 读屏前缀，默认「步骤」 */
  label?: string;
  /** 不画自带的「3/5」：调用方旁边已有 Fraction */
  hideFraction?: boolean;
}

const MAX_CELLS = { main: 16, mini: 16, desk: 12 } as const;

/** Cell kind of one step under the snapshot rule. */
export function cellKind(status: StepStatus, snapshot?: 'unknown' | 'complete'): StepStatus {
  if (snapshot === 'complete') return 'completed';
  if (snapshot === 'unknown') return 'pending';
  return status;
}

export function SegMeter({ steps, category = 'mission', size = 'main', snapshot, label: given, hideFraction }: SegMeterProps) {
  const { t } = useTranslation(['charts', 'common']);
  const label = given ?? t('seg.label');
  const kinds = steps.map((s) => cellKind(s.status, snapshot));
  const n = steps.length;
  const done = kinds.filter((k) => k === 'completed').length;
  const curIdx = kinds.findIndex((k) => k === 'in_progress' || k === 'waiting' || k === 'failed');
  const cur = curIdx >= 0 ? steps[curIdx] : undefined;
  const curKind = curIdx >= 0 ? kinds[curIdx] : undefined;
  const shown = snapshot === 'unknown' ? '—' : String(done);
  const aria = [`${label} ${snapshot === 'unknown' ? t('seg.unknown') : `${done}/${n}`}`, cur && curKind && t('seg.current', { state: stateVisual(curKind).label, text: cur.text })].filter(Boolean).join(t('sep.clause'));
  const mode = n > MAX_CELLS[size] ? (size === 'desk' ? 'fraction' : 'bar') : 'cells';
  const pad = String(n).length < 2 ? 2 : String(n).length;
  return (
    <span role="img" data-stub="SegMeter" data-category={category} data-size={size} data-snapshot={snapshot} data-mode={mode} className={styles.root} aria-label={aria}>
      {mode === 'cells' && (
        <span className={styles.cells} aria-hidden="true">
          {steps.map((s, i) => {
            const k = kinds[i] ?? 'pending';
            const tip = `${String(i + 1).padStart(pad, '0')} │ ${s.text}\n${snapshot === 'unknown' ? t('seg.unknown') : stateVisual(k).label}${s.detail ? `\n${s.detail}` : ''}`;
            return <i key={i} className={`${styles.cell} ${common.tip}`} data-kind={k} data-tip={tip} />;
          })}
        </span>
      )}
      {mode === 'bar' && (
        <span className={styles.bar} aria-hidden="true">
          <i className={styles.barFill} style={{ width: `${(done / n) * 100}%` }} />
          {Array.from({ length: n - 1 }, (_, i) => (
            <b key={i} className={styles.barTick} style={{ left: `${((i + 1) / n) * 100}%` }} />
          ))}
        </span>
      )}
      {!hideFraction && (
        <span className={styles.frac} aria-hidden="true">
          {shown}
          <small>/{n}</small>
        </span>
      )}
      {cur && curKind === 'waiting' && size === 'main' && <span className={styles.waitText}>◆ {t('common:status.pending')}</span>}
      {cur && curKind === 'failed' && size === 'main' && <span className={styles.failText}>✕ {t('common:status.failed')}</span>}
      {snapshot === 'unknown' && size !== 'desk' && <span className={styles.note}>{t('seg.reconnect')}</span>}
    </span>
  );
}
