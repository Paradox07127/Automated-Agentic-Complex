import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../Icon';
import { CanvasGroup, placeFrame, type CanvasGroupProps } from './CanvasGroup';
import { CanvasJoin, joinAt } from './CanvasJoin';
import { CanvasMinimap } from './CanvasMinimap';
import { CanvasNode, type CanvasNodeProps } from './CanvasNode';
import { CanvasWireHits, CanvasWires, slotAt } from './CanvasWires';
import { CanvasZoomBar } from './CanvasZoomBar';
import {
  boundsOf,
  FRAME_PAD,
  fitView,
  groupFrame,
  hotWires,
  layout,
  related,
  resolve,
  revealView,
  wireGeom,
  zoomAt,
  type CanvasFramePad,
  type CanvasJoinEnds,
  type CanvasLayout,
  type CanvasPoint,
  type CanvasRect,
  type CanvasTone,
  type CanvasView,
  type CanvasWireSpec,
  type CanvasWireState,
} from './geometry';
import { at, toneStyle } from './tone';
import styles from './Canvas.module.css';

export type CanvasNodeSpec = Omit<CanvasNodeProps, 'selected'>;

/**
 * A wire between `node`, `node:port` or join ids, known as `from>to`; `slot` sits on its midpoint (a transition's name
 * and length). Only a wire with a `label` can be selected.
 */
export interface CanvasWire extends CanvasWireSpec {
  slot?: ReactNode;
}

/** An any-one join; its wires come from `ins` and `outs`, lit when a source is lit. */
export interface CanvasJoinSpec extends CanvasJoinEnds {
  label: string;
}

/** A legend entry: a wire sample, the join diamond, a trigger's square port, the lock mark, or a port colour. */
export interface CanvasLegendItem {
  mark: CanvasWireState | 'join' | 'trigger' | 'lock' | CanvasTone;
  /** Colour of a lit wire sample, as on the wires it stands for. */
  tone?: CanvasTone;
  label: string;
  /** A short rule before this entry: it starts a new set. */
  sep?: boolean;
}

/** Free canvas of nodes, wires, any-one joins and group frames; pan, zoom, drag. Positions and the view belong to the caller. */
export interface CanvasProps {
  label: string;
  /** Node boxes (world px), state and content; tab order is this order. */
  nodes: CanvasNodeSpec[];
  wires?: CanvasWire[];
  joins?: CanvasJoinSpec[];
  groups?: CanvasGroupProps[];
  /** Pan and zoom; when not given the canvas opens at 100 % (an editor fits every node), again at each size until the user moves the view. */
  view?: CanvasView;
  /** The view at the end of a pan, a wheel or pinch burst, a zoom step or 看全部. */
  onView?: (view: CanvasView) => void;
  selected: string | null;
  onSelect: (id: string | null) => void;
  selectedWire?: string | null;
  onSelectWire?: (id: string | null) => void;
  /** While a node is selected, the wires that do not touch it step back. */
  focusWires?: boolean;
  /** Something dragged in from outside was dropped at `point` (world); the canvas lights up while it is dragged over. */
  onDropItem?: (point: CanvasPoint, data: DataTransfer) => void;
  /** A node's new position, at the end of a drag or per arrow key. */
  onMove: (moves: Record<string, CanvasPoint>) => void;
  /** 整理: puts the default positions back. */
  onArrange: () => void;
  legend: CanvasLegendItem[];
  /** A line between the legend and the zoom bar, gone when it does not fit whole. */
  hint?: string;
  /** Ground texture under the world, moving with it; drawn only with the game's sprites. dots: the node editor's dot grid; hatch: the tech tree's diagonal lines. */
  ground: 'dots' | 'hatch';
  /**
   * tree (default): rounded group areas, a legend capsule and a zoom bar under the minimap at the bottom right. editor:
   * dashed chain frames, the zoom as chips at the top left, a flat legend bar, the minimap alone at the bottom right.
   */
  look?: 'tree' | 'editor';
}

const HOME: CanvasView = { x: 0, y: 0, zoom: 1 };
/** One empty default for wires, joins and groups, so the layout memos keep their deps across renders. */
const NONE: never[] = [];
const SHAPE_MARKS = new Set(['lit', 'off', 'missing', 'hard', 'join', 'trigger']);
const STEP = 8;
const KEYS: Record<string, [number, number]> = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] };
/** A wheel or pinch burst ends after this many ms without an event. */
const WHEEL_IDLE = 200;

type Drag =
  | { kind: 'node'; pointer: number; id: string; sx: number; sy: number; from: CanvasPoint; last: CanvasPoint; moved: boolean; paint?: (p: CanvasPoint | null) => void }
  | { kind: 'pan'; pointer: number; sx: number; sy: number; from: CanvasView; moved: boolean; wire: string | null };
/** Bottom inset of the tree footer, also the editor's gap above the legend, in px. */
const LEGEND_GAP = 16;
/** Margin round the tree's frames, in px. */
const FIT_PAD = 16;

/** The view at 100 % with the rects' top left corner in the canvas's. */
const corner = (rects: CanvasRect[]): CanvasView => {
  const b = boundsOf(rects);
  return { x: FIT_PAD + 4 - b.x, y: FIT_PAD - b.y, zoom: 1 };
};

function Legend({ items, box }: { items: CanvasLegendItem[]; box: Ref<HTMLDivElement> }) {
  return (
    <div ref={box} className={styles.legend} data-dock="" data-legend="">
      {items.map((it) => {
        const shape = SHAPE_MARKS.has(it.mark);
        return (
          <span key={it.label} className={styles.entry}>
            {it.sep && <i className={styles.sep} />}
            {it.mark === 'lock' ? (
              <Icon name="lock" size={12} />
            ) : (
              <i className={styles.mark} data-mark={shape ? it.mark : 'tone'} data-tone={shape ? it.tone : undefined} style={toneStyle(shape ? it.tone : (it.mark as CanvasTone))} />
            )}
            {it.label}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Writes one dragged node's position onto it and onto the joins, wires and frames that move with it, straight to the DOM:
 * a drag frame re-renders nothing. `null` puts back the rendered geometry.
 */
function painter(world: HTMLElement, id: string, nodes: CanvasNodeSpec[], joins: CanvasJoinEnds[], groups: CanvasGroupProps[], geo: CanvasLayout, pad: CanvasFramePad) {
  const rel = related(id, geo.wires, joins, groups);
  const all = (attr: string, keep: Set<string>) => [...world.querySelectorAll<HTMLElement>(`[${attr}]`)].filter((e) => keep.has(e.getAttribute(attr) ?? ''));
  const node = all('data-node', new Set([id]))[0];
  const joinEls = all('data-join', rel.joins);
  const wireEls = all('data-wire', rel.wires);
  const groupEls = all('data-group', rel.groups);
  const wires = geo.wires.filter((w) => rel.wires.has(w.id));
  const home = nodes.find((n) => n.id === id);
  return (p: CanvasPoint | null) => {
    if (!node || !home) return;
    const r = resolve(p ? nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) : nodes, joins);
    node.style.transform = at(p ?? home);
    for (const el of joinEls) {
      const j = r.joins.get(el.dataset.join ?? '');
      if (j) el.style.transform = joinAt(j.at);
    }
    for (const w of wires) {
      const g = wireGeom(w, r);
      if (!g) continue;
      for (const el of wireEls.filter((e) => e.dataset.wire === w.id)) {
        if (el instanceof SVGElement) el.setAttribute('d', g.d);
        else el.style.transform = slotAt(g);
      }
    }
    for (const el of groupEls) {
      const g = groups.find((x) => x.id === el.dataset.group);
      const m = g?.members.flatMap((k) => r.boxes.get(k) ?? []) ?? [];
      if (m.length > 0) placeFrame(el, groupFrame(m, pad));
    }
  };
}

export function Canvas({
  label,
  nodes,
  wires = NONE,
  joins = NONE,
  groups = NONE,
  view,
  onView,
  selected: sel,
  onSelect,
  selectedWire: wireSel = null,
  onSelectWire,
  focusWires = false,
  onDropItem,
  onMove,
  onArrange,
  legend,
  hint,
  ground,
  look = 'tree',
}: CanvasProps) {
  const root = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const drag = useRef<(Drag & { listeners: AbortController }) | null>(null);
  const justDragged = useRef(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [legendH, setLegendH] = useState(0);
  const lastSize = useRef(size);
  const [panning, setPanning] = useState(false);
  const [dropping, setDropping] = useState(false);

  // The view on screen: the caller's, moved live by a gesture that reports when it ends.
  const [live, setLive] = useState<CanvasView | null>(view ?? null);
  const [prevView, setPrevView] = useState(view);
  if (view !== prevView) {
    setPrevView(view);
    setLive(view ?? null);
  }
  const shown = live ?? HOME;
  const liveRef = useRef(shown);
  const report = useRef(onView);
  // What a new size does to the view: opens it again, fits it again, or leaves it where the user moved it, with a selected node that was in view kept in view.
  const held = useRef<'open' | 'all' | 'moved'>('open');
  useLayoutEffect(() => {
    liveRef.current = shown;
    report.current = onView;
  });
  const setView = (v: CanvasView) => {
    liveRef.current = v;
    setLive(v);
  };
  const commitView = (v: CanvasView) => {
    held.current = 'moved';
    setView(v);
    report.current?.(v);
  };

  const pad = FRAME_PAD[look];
  const geo = useMemo(() => layout(nodes, joins, wires, groups, pad), [nodes, joins, wires, groups, pad]);
  const hot = useMemo(() => hotWires(geo.wires, joins, sel), [geo, joins, sel]);
  const slots = useMemo(() => new Map(wires.flatMap((w) => (w.slot == null ? [] : [[`${w.from}>${w.to}`, w.slot] as const]))), [wires]);
  const fitAll = () => {
    const all = [...nodes, ...geo.frames.values()];
    if (look === 'editor') return fitView(all, { w: size.w, h: size.h - legendH - LEGEND_GAP });
    const whole = fitView(all, size, FIT_PAD);
    return whole.zoom < 1 ? whole : corner(all);
  };
  const fit = () => {
    commitView(fitAll());
    held.current = 'all';
  };
  // A tree opens at 100 %, from the top left, as the game's tech tree does; what does not fit is a pan away.
  const open = () => {
    const box = sel == null ? undefined : geo.boxes.get(sel);
    const v = corner([...nodes, ...geo.frames.values()]);
    commitView(box ? revealView(v, box, size) : v);
    held.current = 'open';
  };

  useLayoutEffect(() => {
    const el = root.current;
    const bottom = bottomRef.current;
    if (!el || !bottom) return;
    const measure = () => {
      // On the tree, a keyboard target must clear both the legend and the minimap.
      setSize({ w: el.clientWidth, h: look === 'tree' ? el.clientHeight - bottom.offsetHeight - LEGEND_GAP : el.clientHeight });
      setLegendH(bottom.offsetHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(bottom);
    return () => ro.disconnect();
  }, [look]);

  useLayoutEffect(() => {
    const before = lastSize.current;
    lastSize.current = size;
    if (view !== undefined || size.w <= 0 || size.h <= 0) return;
    if (live == null || held.current !== 'moved') (look === 'editor' || held.current === 'all' ? fit : open)();
    else if (look === 'tree' && sel != null) {
      const box = geo.boxes.get(sel);
      const v = liveRef.current;
      if (box && revealView(v, box, before) === v) setView(revealView(v, box, size));
    }
  }, [view, size]);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // A pan builds on the view it started from and reports at its end.
      if (drag.current) return;
      held.current = 'moved';
      const v = liveRef.current;
      const r = el.getBoundingClientRect();
      // Pinch arrives as a wheel with ctrlKey and zooms, as Ctrl/⌘ + wheel does. Any other wheel pans: Chromium gives a
      // mouse wheel in pixels like a trackpad, so the delta unit cannot tell them apart.
      const unit = e.deltaMode === 0 ? 1 : 33;
      if (e.ctrlKey || e.metaKey) {
        setView(zoomAt(v, v.zoom * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * unit)) * 0.005), { x: e.clientX - r.left, y: e.clientY - r.top }));
      } else {
        setView({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit });
      }
      clearTimeout(idle);
      idle = setTimeout(() => report.current?.(drag.current?.kind === 'pan' ? drag.current.from : liveRef.current), WHEEL_IDLE);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      clearTimeout(idle);
      drag.current?.listeners.abort();
    };
  }, []);

  const toWorld = (clientX: number, clientY: number): CanvasPoint => {
    const r = root.current?.getBoundingClientRect();
    const v = liveRef.current;
    return { x: (clientX - (r?.left ?? 0) - v.x) / v.zoom, y: (clientY - (r?.top ?? 0) - v.y) / v.zoom };
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current) return;
    const t = e.target as Element;
    if (t.closest('[data-dock]')) return;
    justDragged.current = false;
    const nodeEl = t.closest<HTMLElement>('[data-node]');
    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener('blur', () => end(), { signal });
    window.addEventListener('keydown', (key) => {
      if (key.key !== 'Escape' || key.isComposing) return;
      key.preventDefault();
      key.stopPropagation();
      end();
    }, { capture: true, signal });
    const base = { pointer: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false, listeners };
    const n = nodeEl && nodes.find((p) => p.id === nodeEl.dataset.node);
    if (nodeEl && n) {
      nodeEl.setPointerCapture(e.pointerId);
      drag.current = { kind: 'node', ...base, id: n.id, from: { x: n.x, y: n.y }, last: { x: n.x, y: n.y } };
      return;
    }
    // A press on a wire pans like blank space; without a move it selects the wire. Capture on the wire keeps the release on it.
    const hit = t.closest<SVGElement>('[data-hit]');
    (hit ?? root.current)?.setPointerCapture(e.pointerId);
    drag.current = { kind: 'pan', ...base, from: liveRef.current, wire: hit?.dataset.wire ?? null };
  };

  const moveTo = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      if (d.kind === 'pan') setPanning(true);
      if (d.kind === 'node' && worldRef.current) d.paint = painter(worldRef.current, d.id, nodes, joins, groups, geo, pad);
    }
    if (d.kind === 'node') {
      const z = liveRef.current.zoom;
      d.last = { x: Math.round(d.from.x + dx / z), y: Math.round(d.from.y + dy / z) };
      d.paint?.(d.last);
    } else {
      setView({ ...d.from, x: d.from.x + dx, y: d.from.y + dy });
    }
  };

  const end = (e?: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || (e && e.pointerId !== d.pointer)) return;
    drag.current = null;
    d.listeners.abort();
    const commit = e?.type === 'pointerup';
    if (d.kind === 'node') {
      // Put the rendered geometry back first: if the caller keeps the old position, nothing re-renders to undo the drag.
      d.paint?.(null);
      justDragged.current = d.moved || !commit;
      if (d.moved && commit) onMove({ [d.id]: d.last });
    } else {
      setPanning(false);
      if (!commit) {
        if (d.moved) setView(d.from);
      } else if (d.moved) commitView(liveRef.current);
      else if (d.wire) onSelectWire?.(d.wire);
      else {
        onSelect(null);
        onSelectWire?.(null);
      }
    }
  };

  const click = (e: MouseEvent<HTMLDivElement>) => {
    // A pointer click (detail ≥ 1) on a wire was handled on pointerup; detail 0 is an assistive or keyboard click.
    const hit = (e.target as Element).closest<SVGElement>('[data-hit]');
    if (hit) {
      if (e.detail === 0) onSelectWire?.(hit.dataset.wire ?? null);
      return;
    }
    const n = (e.target as Element).closest<HTMLElement>('[data-node]');
    if (!n) return;
    if (e.detail && justDragged.current) return;
    onSelect(n.dataset.node ?? null);
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && (sel != null || wireSel != null)) {
      e.stopPropagation();
      if (sel != null) onSelect(null);
      if (wireSel != null) onSelectWire?.(null);
      return;
    }
    const hit = (e.target as Element).closest<SVGElement>('[data-hit]');
    if (hit && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onSelectWire?.(hit.dataset.wire ?? null);
      return;
    }
    const n = (e.target as Element).closest<HTMLElement>('[data-node]');
    const step = KEYS[e.key];
    const cur = nodes.find((p) => p.id === n?.dataset.node);
    if (!step || !cur || cur.id !== sel) return;
    e.preventDefault();
    const to = { x: cur.x + step[0], y: cur.y + step[1] };
    onMove({ [cur.id]: to });
    if (size.w === 0) return;
    const v = revealView(liveRef.current, { ...to, w: cur.w, h: cur.h }, size);
    if (v !== liveRef.current) commitView(v);
  };

  // A node or labelled wire reached by Tab is panned into view; one under the pointer is already in it.
  const focus = (e: FocusEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement | SVGElement;
    const mid = geo.wires.find((w) => w.id === t.dataset.wire)?.mid;
    const box = t.dataset.node != null ? geo.boxes.get(t.dataset.node) : mid && { x: mid.x - 8, y: mid.y - 8, w: 16, h: 16 };
    if (!box || drag.current || size.w === 0) return;
    const v = revealView(liveRef.current, box, size);
    if (v !== liveRef.current) commitView(v);
  };

  const dragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropItem) return;
    e.preventDefault();
    setDropping(true);
  };
  const dragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!root.current?.contains(e.relatedTarget as Node | null)) setDropping(false);
  };
  const drop = (e: DragEvent<HTMLDivElement>) => {
    if (!onDropItem) return;
    e.preventDefault();
    setDropping(false);
    onDropItem(toWorld(e.clientX, e.clientY), e.dataTransfer);
  };

  const zoomStep = (s: -1 | 1) => {
    const v = liveRef.current;
    commitView(zoomAt(v, Math.round(v.zoom * 10 + s) / 10, { x: size.w / 2, y: size.h / 2 }));
  };

  const zoomBar = <CanvasZoomBar look={look} zoom={shown.zoom} onZoom={zoomStep} onArrange={onArrange} onFit={fit} />;

  const world = useMemo(
    () => (
      <>
        {groups.map((g) => {
          const frame = geo.frames.get(g.id);
          return frame ? <CanvasGroup key={g.id} {...g} frame={frame} /> : null;
        })}
        <CanvasWires wires={geo.wires} slots={slots} hot={hot} picked={wireSel} />
        {joins.map((j) => {
          const at = geo.joins.get(j.id);
          return at ? <CanvasJoin key={j.id} id={j.id} label={j.label} center={at.at} lit={at.lit} /> : null;
        })}
        {nodes.map((n) => (
          <CanvasNode key={n.id} {...n} selected={n.id === sel} />
        ))}
        <CanvasWireHits wires={geo.wires} picked={wireSel} />
      </>
    ),
    [groups, geo, slots, hot, wireSel, joins, nodes, sel],
  );

  return (
    <div
      ref={root}
      className={styles.root}
      data-stub="Canvas"
      data-look={look}
      data-cut="pan"
      data-panning={panning || undefined}
      data-drop={dropping || undefined}
      role="group"
      aria-label={label}
      onPointerDown={down}
      onPointerMove={moveTo}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onClick={click}
      onKeyDown={key}
      onFocus={focus}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={dragLeave}
      onDrop={drop}
    >
      <i className={styles.ground} data-ground={ground} aria-hidden="true" style={{ '--gx': `${shown.x}px`, '--gy': `${shown.y}px`, '--gz': shown.zoom } as CSSProperties} />
      <div ref={worldRef} className={styles.world} data-world="" data-dim={(focusWires && sel != null && geo.boxes.has(sel)) || undefined} style={{ transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.zoom})` }}>
        {world}
      </div>
      {look === 'editor' && (
        <div className={styles.ctl} data-dock="">
          {zoomBar}
        </div>
      )}
      <div className={styles.foot} ref={look === 'tree' ? bottomRef : null}>
        <Legend items={legend} box={look === 'editor' ? bottomRef : null} />
        {hint && (
          <span className={styles.hint}>
            <span>{hint}</span>
          </span>
        )}
        <div className={styles.dock} data-dock="">
          <CanvasMinimap look={look} items={nodes} view={shown} size={look === 'tree' ? { w: size.w, h: size.h + legendH + LEGEND_GAP } : size} selected={sel} />
          {look === 'tree' && zoomBar}
        </div>
      </div>
    </div>
  );
}
