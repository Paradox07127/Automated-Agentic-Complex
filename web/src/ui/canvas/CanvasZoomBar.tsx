import { useTranslation } from 'react-i18next';
import i18n from '../../i18n';
import styles from './CanvasZoomBar.module.css';

/**
 * tree: a bar of −, the zoom in per cent, +, then 整理 (back to the default layout, when there is one) and 看全部 (fit
 * every node). editor: the zoom as a chip and 整图 (fit every node).
 */
export interface CanvasZoomBarProps {
  look?: 'tree' | 'editor';
  zoom: number;
  /** One step out (-1) or in (1). */
  onZoom: (step: -1 | 1) => void;
  onArrange?: (() => void) | undefined;
  onFit: () => void;
}

export function CanvasZoomBar({ look = 'tree', zoom, onZoom, onArrange, onFit }: CanvasZoomBarProps) {
  const { t } = useTranslation('ui', { i18n });
  const pct = `${Math.round(zoom * 100)}%`;
  if (look === 'editor')
    return (
      <div className={styles.chips} data-stub="CanvasZoomBar" role="group" aria-label={t('canvas.zoom')}>
        <span className={styles.chip} data-pct="">
          {pct}
        </span>
        <button type="button" data-fit="" onClick={onFit}>
          {t('canvas.fitGraph')}
        </button>
      </div>
    );
  return (
    <div className={styles.bar} data-stub="CanvasZoomBar" role="group" aria-label={t('canvas.zoom')}>
      <button type="button" aria-label={t('canvas.zoomOut')} onClick={() => onZoom(-1)}>
        −
      </button>
      <b className={styles.pct} data-pct="">
        {pct}
      </b>
      <button type="button" aria-label={t('canvas.zoomIn')} onClick={() => onZoom(1)}>
        +
      </button>
      <i className={styles.rule} />
      {onArrange && (
        <button type="button" data-word="" onClick={onArrange}>
          {t('canvas.arrange')}
        </button>
      )}
      <button type="button" data-word="" onClick={onFit}>
        {t('canvas.fitAll')}
      </button>
    </div>
  );
}
