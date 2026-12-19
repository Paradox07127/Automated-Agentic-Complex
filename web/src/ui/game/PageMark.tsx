import styles from './PageMark.module.css';

/** 页面水印：游戏弹窗左上的标志（common_pop_up_logo），按主题字色淡淡压在所在定位容器的左上角；没有游戏贴图时不画。不接点击，不开合成层。 */
export type PageMarkProps = Record<string, never>;

export function PageMark() {
  return <i className={styles.mark} data-stub="PageMark" aria-hidden="true" />;
}
