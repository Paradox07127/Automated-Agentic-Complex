import { useTranslation } from 'react-i18next';
import { Btn } from '../Btn';
import styles from './CanvasZoomBar.module.css';

/** Zoom bar: −, the zoom in per cent, +, then 整理 (back to the default layout) and 看全部 (fit every node). */
export interface CanvasZoomBarProps {
  zoom: number;
  /** One step out (-1) or in (1). */
  onZoom: (step: -1 | 1) => void;
  onArrange: () => void;
  onFit: () => void;
}

export function CanvasZoomBar({ zoom, onZoom, onArrange, onFit }: CanvasZoomBarProps) {
  const { t } = useTranslation('ui');
  return (
    <div className={styles.bar} data-stub="CanvasZoomBar" role="toolbar" aria-label={t('canvas.zoom')}>
      <Btn variant="text" size="sm" dense label={t('canvas.zoomOut')} onClick={() => onZoom(-1)}>
        −
      </Btn>
      <span className={styles.pct}>{Math.round(zoom * 100)}%</span>
      <Btn variant="text" size="sm" dense label={t('canvas.zoomIn')} onClick={() => onZoom(1)}>
        +
      </Btn>
      <i className={styles.rule} />
      <Btn variant="text" size="sm" onClick={onArrange}>
        {t('canvas.arrange')}
      </Btn>
      <Btn variant="text" size="sm" onClick={onFit}>
        {t('canvas.fitAll')}
      </Btn>
    </div>
  );
}
