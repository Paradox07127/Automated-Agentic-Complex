import { useTranslation } from 'react-i18next';
import type { useLivePreview } from '../../../features/character/usePreview';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import styles from './MotionGraph.module.css';

/** The cell the shell draws the live preview into, not into the page's layer under the editor (usePreview.ts). */
export function StageCell({ cell, live, label, tag }: { cell: (el: HTMLDivElement | null) => void; live: ReturnType<typeof useLivePreview>; label?: string; tag?: string | null }) {
  const { t } = useTranslation('character');
  return (
    <div ref={cell} className={styles.pv} data-preview-stage="" data-preview-layer="">
      {label && <span className={styles.pvLabel}>{label}</span>}
      {tag && <span className={styles.pvTag} title={tag}>{tag}</span>}
      {live.progress != null && (
        <span className={styles.pvLoad}>
          <LoadBar fraction={live.progress} />
        </span>
      )}
      {live.phase === 'failed' && (
        <p className={styles.pvNote} role="status">
          {live.message}
          <Btn size="xs" icon="refresh" onClick={live.retry}>
            {t('stage.retryPreview')}
          </Btn>
        </p>
      )}
    </div>
  );
}
