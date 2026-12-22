import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { localMidnight } from '../domain';
import { intlLocale } from '../i18n';
import { Btn } from './Btn';
import styles from './ErrBar.module.css';
import { GLYPH } from './Toast';

/** 出错条：浅一级底色加 1 px 墨色框，文字前一个黄色小旗（失败 ■ 或注意 ▲），写原因、数据时间和重试。 */
export interface ErrBarProps {
  /** 原因 */
  message: string;
  /** 默认 danger */
  tone?: 'danger' | 'warning';
  /** 下面数据的时间（epoch ms），显示「下面是 hh:mm 的数据」；不是今天的连日期一起写 */
  staleAt?: number;
  /** 重试 */
  onRetry?: () => void;
  /** 附加操作 */
  extra?: ReactNode;
  /** 原因下面的第二行：细节文字 */
  detail?: ReactNode;
  /** 右端的按钮区 */
  actions?: ReactNode;
}

/** `14:31` today, else with its day: `10月29日 23:50`. */
function staleTime(at: number): string {
  if (localMidnight(at) === localMidnight(Date.now())) return formatClock(at);
  return `${new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(at)} ${formatClock(at)}`;
}

export function ErrBar({ message, tone = 'danger', staleAt, onRetry, extra, detail, actions }: ErrBarProps) {
  const { t } = useTranslation(['ui', 'common']);
  const words = (
    <>
      <span className={styles.msg}>{message}</span>
      {staleAt != null && <span className={styles.stale}>{t('errBar.staleData', { time: staleTime(staleAt) })}</span>}
    </>
  );
  return (
    <div role="alert" className={styles.bar} data-stub="ErrBar" data-tone={tone}>
      <svg className={styles.glyph} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d={GLYPH[tone]} fill="currentColor" />
      </svg>
      <span className={styles.vh}>{t(tone === 'danger' ? 'errBar.failedPrefix' : 'errBar.warningPrefix')}</span>
      {detail == null ? (
        words
      ) : (
        <span className={styles.text}>
          <span className={styles.line}>{words}</span>
          <span className={styles.detail} data-part="detail">
            {detail}
          </span>
        </span>
      )}
      <span className={styles.sp} />
      {extra}
      {onRetry && (
        <Btn size="sm" icon="refresh" onClick={onRetry}>
          {t('common:actions.retry')}
        </Btn>
      )}
      {actions != null && (
        <span className={styles.actions} data-part="actions">
          {actions}
        </span>
      )}
    </div>
  );
}
