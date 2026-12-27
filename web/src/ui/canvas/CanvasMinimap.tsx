import { fitBox, type CanvasRect, type CanvasView } from './geometry';
import styles from './CanvasMinimap.module.css';

/** An editor's whole-graph thumbnail: every node as a block, the selected one and the gaps marked, and a frame round what the viewport shows. */
export interface CanvasMinimapProps {
  /** Node boxes, world px. */
  items: Array<CanvasRect & { id?: string; shape?: string | undefined }>;
  view: CanvasView;
  /** Viewport, screen px. */
  size: { w: number; h: number };
  selected?: string | null;
}

/** Size, px. */
const MAP = { w: 140, h: 86 };

export function CanvasMinimap({ items, view, size, selected }: CanvasMinimapProps) {
  const seen = { x: -view.x / view.zoom, y: -view.y / view.zoom, w: size.w / view.zoom, h: size.h / view.zoom };
  const k = fitBox([...items, seen], MAP, 0);
  const place = (r: CanvasRect) => ({ left: r.x * k.zoom + k.x, top: r.y * k.zoom + k.y, width: r.w * k.zoom, height: r.h * k.zoom });
  return (
    <div className={styles.map} data-stub="CanvasMinimap" aria-hidden="true" style={{ width: MAP.w, height: MAP.h }}>
      {items.map((r, i) => (
        <i key={r.id ?? i} className={styles.item} data-gap={r.shape === 'gap' || undefined} data-sel={(r.id != null && r.id === selected) || undefined} style={place(r)} />
      ))}
      <i className={styles.seen} data-seen="" style={place(seen)} />
    </div>
  );
}
