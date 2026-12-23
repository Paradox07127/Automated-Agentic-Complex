import { useSyncExternalStore } from 'react';
import styles from './DecoLayer.module.css';

/** 整屏装饰层（样机 .dk） */
export interface DecoLayerProps {
  tone?: 'dark' | 'paper';
  panel?: boolean;
  /** false：内容框伸到右上角的屏不放点阵，免得从半透明的框里透出来（默认 true） */
  lattice?: boolean;
}

const kitOn = () => document.documentElement.dataset.kit !== undefined;

function onKit(changed: () => void) {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-kit'] });
  return () => watch.disconnect();
}

export function DecoLayer({ tone = 'dark', panel, lattice = true }: DecoLayerProps) {
  const kit = useSyncExternalStore(onKit, kitOn, () => false);
  return (
    <div className={styles.layer} data-stub="DecoLayer" data-tone={tone} data-panel={panel || undefined} aria-hidden="true" hidden={!kit}>
      {kit && (
        <>
          <i className={styles.bar} data-deco="bar" />
          <i className={`${styles.sprite} ${styles.markL}`} data-deco="left" />
          <i className={`${styles.sprite} ${styles.ruleL}`} data-deco="ruler" />
          <i className={`${styles.sprite} ${styles.markR}`} data-deco="right" />
          <i className={`${styles.sprite} ${styles.ruleR}`} data-deco="ruler" />
          {lattice && <i className={`${styles.sprite} ${styles.lattice}`} data-deco="lattice" />}
          <i className={`${styles.sprite} ${styles.prts}`} data-deco="contour" />
        </>
      )}
    </div>
  );
}
