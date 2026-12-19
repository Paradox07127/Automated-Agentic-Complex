import { fitBox, type CanvasNodeState, type CanvasRect, type CanvasView } from './geometry';
import styles from './CanvasMinimap.module.css';

/** Whole-graph thumbnail: every node as a block in its state colour, and a frame round what the viewport shows. */
export interface CanvasMinimapProps {
  /** Node boxes, world px. */
  items: Array<CanvasRect & { state?: CanvasNodeState | undefined }>;
  view: CanvasView;
  /** Viewport, screen px. */
  size: { w: number; h: number };
}

const MAP = { w: 140, h: 86 };

export function CanvasMinimap({ items, view, size }: CanvasMinimapProps) {
  const seen = { x: -view.x / view.zoom, y: -view.y / view.zoom, w: size.w / view.zoom, h: size.h / view.zoom };
  const k = fitBox([...items, seen], MAP);
  const place = (r: CanvasRect) => ({ left: r.x * k.zoom + k.x, top: r.y * k.zoom + k.y, width: r.w * k.zoom, height: r.h * k.zoom });
  return (
    <div className={styles.map} data-stub="CanvasMinimap" data-depth="" aria-hidden="true" style={{ width: MAP.w, height: MAP.h }}>
      {items.map((r, i) => (
        <i key={i} className={styles.item} data-state={r.state} style={place(r)} />
      ))}
      <i className={styles.seen} style={place(seen)} />
    </div>
  );
}
