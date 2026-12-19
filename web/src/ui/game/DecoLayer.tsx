import { useSyncExternalStore } from 'react';
import styles from './DecoLayer.module.css';

/** 整屏装饰层（样机 .dk）：只画在两侧 30 px 和底部 16 px 的留白里——四角角标、左缘黄条、字标和刻度、右缘 ENDFIELD 竖字和刻度、底边条码、码纹和编号、右上点阵；
 *  纸面底右下再放一枚等高线圆。铺满最近的定位祖先、不占布局、不接指针、读屏跳过。只在有游戏贴图时画，没有时整层不渲染。 */
export interface DecoLayerProps {
  /** dark：深色底上画白（默认）；paper：纸面和角色展示台上画墨色 */
  tone?: 'dark' | 'paper';
  /** 右侧有面板的屏（角色各页）：不放右上点阵、右缘竖字和它的刻度，也不放等高线圆 */
  panel?: boolean;
}

const kitOn = () => document.documentElement.dataset.kit !== undefined;

function onKit(changed: () => void) {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-kit'] });
  return () => watch.disconnect();
}

export function DecoLayer({ tone = 'dark', panel }: DecoLayerProps) {
  const kit = useSyncExternalStore(onKit, kitOn, () => false);
  return (
    <div className={styles.layer} data-stub="DecoLayer" data-tone={tone} data-panel={panel || undefined} aria-hidden="true" hidden={!kit}>
      {kit && (
        <>
          <i className={styles.corner} data-deco="corner" data-at="tl" />
          <i className={styles.corner} data-deco="corner" data-at="tr" />
          <i className={styles.corner} data-deco="corner" data-at="bl" />
          <i className={styles.corner} data-deco="corner" data-at="br" />
          <i className={styles.bar} data-deco="bar" />
          <i className={`${styles.sprite} ${styles.markL}`} data-deco="left" />
          <i className={`${styles.sprite} ${styles.ruleL}`} data-deco="ruler" />
          <i className={`${styles.sprite} ${styles.markR}`} data-deco="right" />
          <i className={`${styles.sprite} ${styles.ruleR}`} data-deco="ruler" />
          <i className={`${styles.sprite} ${styles.code}`} data-deco="barcode" />
          <i className={`${styles.sprite} ${styles.code2}`} data-deco="barcode" />
          <i className={styles.rule} data-deco="rule" />
          <i className={`${styles.sprite} ${styles.hud}`} data-deco="rule" />
          <i className={`${styles.sprite} ${styles.serial}`} data-deco="serial" />
          <i className={`${styles.sprite} ${styles.lattice}`} data-deco="lattice" />
          <i className={`${styles.sprite} ${styles.prts}`} data-deco="contour" />
        </>
      )}
    </div>
  );
}
