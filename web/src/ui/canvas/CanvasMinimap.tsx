import { fitBox, type CanvasNodeState, type CanvasRect, type CanvasView } from './geometry';
import styles from './CanvasMinimap.module.css';

/**
 * Whole-graph thumbnail: every node as a block in its state colour, and a frame round what the viewport shows. tree marks
 * the nodes that are on; editor marks the selected node and the gaps.
 */
export interface CanvasMinimapProps {
  look?: 'tree' | 'editor';
  /** Node boxes, world px. */
  items: Array<CanvasRect & { id?: string; state?: CanvasNodeState | undefined; shape?: string | undefined }>;
  view: CanvasView;
  /** Viewport, screen px. */
  size: { w: number; h: number };
  selected?: string | null;
}

/** Size and the room kept round the fit, px. */
const MAP = { tree: { w: 126, h: 84, pad: 3 }, editor: { w: 140, h: 86, pad: 0 } };

export function CanvasMinimap({ look = 'tree', items, view, size, selected }: CanvasMinimapProps) {
  const map = MAP[look];
  const seen = { x: -view.x / view.zoom, y: -view.y / view.zoom, w: size.w / view.zoom, h: size.h / view.zoom };
  const k = fitBox([...items, seen], map, map.pad);
  const place = (r: CanvasRect) => ({ left: r.x * k.zoom + k.x, top: r.y * k.zoom + k.y, width: r.w * k.zoom, height: r.h * k.zoom });
  return (
    <div className={styles.map} data-stub="CanvasMinimap" data-look={look} data-depth="" aria-hidden="true" style={{ width: map.w, height: map.h }}>
      {items.map((r, i) => (
        <i key={r.id ?? i} className={styles.item} data-state={r.state} data-gap={r.shape === 'gap' || undefined} data-sel={(r.id != null && r.id === selected) || undefined} style={place(r)} />
      ))}
      <i className={styles.seen} data-seen="" style={place(seen)} />
    </div>
  );
}
