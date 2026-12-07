import { useTranslation } from 'react-i18next';
import styles from './Spinner.module.css';

/** 加载条：48×6 的分格灰条上两格黄块循环走过；减少动效时静止。 */
export interface SpinnerProps {
  /** 读屏文字，默认「正在读取」 */
  label?: string;
}

export function Spinner({ label }: SpinnerProps) {
  const { t } = useTranslation('ui');
  return <span role="progressbar" aria-label={label ?? t('loading')} aria-busy="true" className={styles.spin} data-stub="Spinner" />;
}
