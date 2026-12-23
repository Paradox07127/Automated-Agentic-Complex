import styles from './PageMark.module.css';

/** 页面水印 */
export type PageMarkProps = Record<string, never>;

export function PageMark() {
  return <i className={styles.mark} data-stub="PageMark" aria-hidden="true" />;
}
