import { useSyncExternalStore } from 'react';
import { Barcode, MicroLabel } from './Marks';
import styles from './DecoLayer.module.css';

/** 整屏装饰层：只画在两侧 30 px 和底部 16 px 的留白里——四角角标、左缘竖排字标和刻度、右缘竖字、底边条码和编号。铺满最近的定位祖先、不占布局、不接指针、读屏跳过。只在有游戏贴图时画，没有时整层不渲染。 */
export interface DecoLayerProps {
  /** dark：深色底上画白（默认）；paper：纸面底上画墨色 */
  tone?: 'dark' | 'paper';
}

const kitOn = () => document.documentElement.dataset.kit !== undefined;

function onKit(changed: () => void) {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-kit'] });
  return () => watch.disconnect();
}

export function DecoLayer({ tone = 'dark' }: DecoLayerProps) {
  const kit = useSyncExternalStore(onKit, kitOn, () => false);
  return (
    <div className={styles.layer} data-stub="DecoLayer" data-tone={tone} aria-hidden="true" hidden={!kit}>
      {kit && (
        <>
          <i className={styles.corner} data-deco="corner" data-at="tl" />
          <i className={styles.corner} data-deco="corner" data-at="tr" />
          <i className={styles.corner} data-deco="corner" data-at="bl" />
          <i className={styles.corner} data-deco="corner" data-at="br" />
          <span className={styles.left} data-deco="left">
            <MicroLabel>Agentic Complex</MicroLabel>
          </span>
          <i className={styles.right} data-deco="right" />
          <span className={styles.codes} data-deco="barcode">
            <Barcode width={62} height={10} />
            <Barcode width={100} height={6} />
          </span>
          <i className={styles.rule} data-deco="rule" />
          <span className={styles.serial} data-deco="serial">
            <MicroLabel>EF-0451</MicroLabel>
          </span>
        </>
      )}
    </div>
  );
}
