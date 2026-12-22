import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../Icon';
import { useControlled } from '../useControlled';
import { CanvasGroup, placeFrame, type CanvasGroupProps } from './CanvasGroup';
import { CanvasJoin, joinAt } from './CanvasJoin';
import { CanvasMinimap } from './CanvasMinimap';
import { CanvasNode, type CanvasNodeProps } from './CanvasNode';
import { CanvasWireHits, CanvasWires, slotAt } from './CanvasWires';
import { CanvasZoomBar } from './CanvasZoomBar';
import {
  FRAME_PAD,
  fitView,
  groupFrame,
  hotWires,
  layout,
  portsOf,
  related,
  resolve,
  revealView,
  wireGeom,
  wirePath,
  zoomAt,
  type CanvasFramePad,
  type CanvasJoinEnds,
  type CanvasLayout,
  type CanvasPoint,
  type CanvasTone,
  type CanvasView,
  type CanvasWireSpec,
  type CanvasWireState,
} from './geometry';
import { at, toneStyle } from './tone';
import wireStyles from './CanvasWires.module.css';
import styles from './Canvas.module.css';

export type CanvasNodeSpec = Omit<CanvasNodeProps, 'selected' | 'linkable'>;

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
  /** Accessible name of the canvas. */
  label: string;
  /** Node boxes (world px), state and content; tab order is this order. */
  nodes: CanvasNodeSpec[];
  wires?: CanvasWire[];
  joins?: CanvasJoinSpec[];
  groups?: CanvasGroupProps[];
  /** Pan and zoom; when not given the canvas fits every node once it knows its size, and reports that view. */
  view?: CanvasView;
  /** The view at the end of a pan, a wheel or pinch burst, a zoom step or 看全部. */
  onView?: (view: CanvasView) => void;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  /** The selected wire, `from>to`; drawn bolder. */
  selectedWire?: string | null;
  onSelectWire?: (id: string | null) => void;
  /** While a node is selected, the wires that do not touch it step back. */
  focusWires?: boolean;
  /** Something dragged in from outside was dropped at `point` (world); the canvas lights up while it is dragged over. */
  onDropItem?: (point: CanvasPoint, data: DataTransfer) => void;
  /** New positions: one node at the end of a drag or per arrow key, every node on 整理. Without it the canvas keeps them. */
  onMove?: (moves: Record<string, CanvasPoint>) => void;
  /** Default positions, for 整理; without it there is no 整理. */
  arrange?: () => Record<string, CanvasPoint>;
  /** A wire dragged out of a port: its port `node:port`, the port it was dropped on (or null) and the drop point (world). */
  onConnect?: (from: string, to: string | null, at: CanvasPoint) => void;
  legend?: CanvasLegendItem[];
  /** Ground texture under the world, moving with it; drawn only with the game's sprites. dots: the node editor's dot grid; hatch: the tech tree's diagonal lines. */
  ground?: 'dots' | 'hatch';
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
  | { kind: 'pan'; pointer: number; sx: number; sy: number; from: CanvasView; moved: boolean; wire: string | null }
  | { kind: 'link'; pointer: number; sx: number; sy: number; from: string; start: CanvasPoint; moved: boolean };
/** Room kept between 看全部's fit and the legend along the bottom: the legend's own inset. */
const LEGEND_GAP = 16;

function Legend({ items, box }: { items: CanvasLegendItem[]; box: Ref<HTMLDivElement> }) {
  return (
    <div ref={box} className={styles.legend} data-dock="" data-legend="">
      {items.map((it) => {
        const shape = SHAPE_MARKS.has(it.mark);
        return (
          <Fragment key={it.label}>
            {it.sep && <i className={styles.sep} data-sep="" />}
            <span className={styles.entry}>
              {it.mark === 'lock' ? (
                <Icon name="lock" size={12} />
              ) : (
                <i className={styles.mark} data-mark={shape ? it.mark : 'tone'} data-tone={shape ? it.tone : undefined} style={toneStyle(shape ? it.tone : (it.mark as CanvasTone))} />
              )}
              {it.label}
            </span>
          </Fragment>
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
  selected,
  onSelect,
  selectedWire,
  onSelectWire,
  focusWires = false,
  onDropItem,
  onMove,
  arrange,
  onConnect,
  legend,
  ground,
  look = 'tree',
}: CanvasProps) {
  const root = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<SVGPathElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const justDragged = useRef(false);
  const pointerFocus = useRef(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [legendH, setLegendH] = useState(0);
  const [panning, setPanning] = useState(false);
  const [own, setOwn] = useState<Record<string, CanvasPoint>>({});
  const [sel, setSel] = useControlled(selected ?? null, onSelect);
  const [wireSel, setWireSel] = useControlled(selectedWire ?? null, onSelectWire);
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
  useLayoutEffect(() => {
    liveRef.current = shown;
    report.current = onView;
  });
  const setView = (v: CanvasView) => {
    liveRef.current = v;
    setLive(v);
  };
  const commitView = (v: CanvasView) => {
    setView(v);
    report.current?.(v);
  };

  const placed = useMemo(() => (onMove ? nodes : nodes.map((n) => (own[n.id] ? { ...n, ...own[n.id] } : n))), [nodes, own, onMove]);
  const move = (m: Record<string, CanvasPoint>) => (onMove ? onMove(m) : setOwn((o) => ({ ...o, ...m })));
  const pad = FRAME_PAD[look];
  const geo = useMemo(() => layout(placed, joins, wires, groups, pad), [placed, joins, wires, groups, pad]);
  const hot = useMemo(() => hotWires(geo.wires, joins, sel), [geo, joins, sel]);
  const slots = useMemo(() => new Map(wires.flatMap((w) => (w.slot == null ? [] : [[`${w.from}>${w.to}`, w.slot] as const]))), [wires]);
  const everything = () => [...placed, ...geo.frames.values()];
  const showLegend = !!legend && legend.length > 0;
  const fitAll = () => fitView(everything(), legendH > 0 ? { w: size.w, h: size.h - legendH - LEGEND_GAP } : size);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      setLegendH(legendRef.current?.offsetHeight ?? 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (legendRef.current) ro.observe(legendRef.current);
    return () => ro.disconnect();
  }, [showLegend]);

  // No view from the caller: show everything once the size is known.
  useEffect(() => {
    if (live == null && size.w > 0 && size.h > 0) commitView(fitAll());
  });

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // A pan builds on the view it started from and reports at its end.
      if (drag.current) return;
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
      idle = setTimeout(() => report.current?.(liveRef.current), WHEEL_IDLE);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      clearTimeout(idle);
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
    // The add cell takes no capture, so `up` may never run to clear pointerFocus.
    if (nodeEl?.dataset.shape === 'add') return;
    pointerFocus.current = true;
    const port = t.closest<HTMLElement>('[data-port]');
    const base = { pointer: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false };
    if (onConnect && nodeEl && port) {
      root.current?.setPointerCapture(e.pointerId);
      drag.current = { kind: 'link', ...base, from: `${nodeEl.dataset.node}:${port.dataset.port}`, start: toWorld(e.clientX, e.clientY) };
      return;
    }
    const n = nodeEl && placed.find((p) => p.id === nodeEl.dataset.node);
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
      if (d.kind === 'node' && worldRef.current) d.paint = painter(worldRef.current, d.id, placed, joins, groups, geo, pad);
    }
    if (d.kind === 'node') {
      const z = liveRef.current.zoom;
      d.last = { x: Math.round(d.from.x + dx / z), y: Math.round(d.from.y + dy / z) };
      d.paint?.(d.last);
    } else if (d.kind === 'pan') {
      setView({ ...d.from, x: d.from.x + dx, y: d.from.y + dy });
    } else {
      linkRef.current?.setAttribute('d', wirePath(d.start, toWorld(e.clientX, e.clientY)));
    }
  };

  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d && e.pointerId !== d.pointer) return;
    drag.current = null;
    pointerFocus.current = false;
    if (!d) return;
    if (d.kind === 'node' && d.moved) {
      // Put the rendered geometry back first: if the caller keeps the old position, nothing re-renders to undo the drag.
      d.paint?.(null);
      justDragged.current = true;
      move({ [d.id]: d.last });
    } else if (d.kind === 'pan') {
      setPanning(false);
      if (d.moved) report.current?.(liveRef.current);
      else if (d.wire) setWireSel(d.wire);
      else {
        setSel(null);
        setWireSel(null);
      }
    } else if (d.kind === 'link') {
      linkRef.current?.setAttribute('d', '');
      if (!d.moved) return;
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const hit = under?.closest<HTMLElement>('[data-port]');
      const owner = hit && root.current?.contains(hit) ? hit.closest<HTMLElement>('[data-node]') : null;
      const gapEl = !hit && under && root.current?.contains(under) ? under.closest<HTMLElement>('[data-shape="gap"]') : null;
      const gap = gapEl && placed.find((p) => p.id === gapEl.dataset.node);
      const gapIn = gap && portsOf(gap).in[0];
      const to = owner && hit ? `${owner.dataset.node}:${hit.dataset.port}` : gap ? (gapIn ? `${gap.id}:${gapIn.id}` : gap.id) : null;
      onConnect?.(d.from, to, toWorld(e.clientX, e.clientY));
    }
  };

  const click = (e: MouseEvent<HTMLDivElement>) => {
    // A pointer click (detail ≥ 1) on a wire was handled on pointerup; detail 0 is an assistive or keyboard click.
    const hit = (e.target as Element).closest<SVGElement>('[data-hit]');
    if (hit) {
      if (e.detail === 0) setWireSel(hit.dataset.wire ?? null);
      return;
    }
    const n = (e.target as Element).closest<HTMLElement>('[data-node]');
    if (!n) return;
    if (justDragged.current) {
      justDragged.current = false;
      return;
    }
    if (n.dataset.shape === 'add') {
      placed.find((p) => p.id === n.dataset.node)?.onPress?.();
      return;
    }
    setSel(n.dataset.node ?? null);
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && (sel != null || wireSel != null)) {
      e.stopPropagation();
      if (sel != null) setSel(null);
      if (wireSel != null) setWireSel(null);
      return;
    }
    const hit = (e.target as Element).closest<SVGElement>('[data-hit]');
    if (hit && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      setWireSel(hit.dataset.wire ?? null);
      return;
    }
    const n = (e.target as Element).closest<HTMLElement>('[data-node]');
    const step = KEYS[e.key];
    const cur = placed.find((p) => p.id === n?.dataset.node);
    if (!step || !cur || cur.id !== sel) return;
    e.preventDefault();
    const to = { x: cur.x + step[0], y: cur.y + step[1] };
    move({ [cur.id]: to });
    if (size.w === 0) return;
    const v = revealView(liveRef.current, { ...to, w: cur.w, h: cur.h }, size);
    if (v !== liveRef.current) commitView(v);
  };

  // A node or labelled wire reached by Tab is panned into view; one under the pointer is already in it.
  const focus = (e: FocusEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement | SVGElement;
    const mid = geo.wires.find((w) => w.id === t.dataset.wire)?.mid;
    const box = t.dataset.node != null ? geo.boxes.get(t.dataset.node) : mid && { x: mid.x - 8, y: mid.y - 8, w: 16, h: 16 };
    if (!box || pointerFocus.current || size.w === 0) return;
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

  const zoomBar = <CanvasZoomBar look={look} zoom={shown.zoom} onZoom={zoomStep} onArrange={arrange && (() => move(arrange()))} onFit={() => commitView(fitAll())} />;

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
        {placed.map((n) => (
          <CanvasNode key={n.id} {...n} selected={n.id === sel} linkable={!!onConnect} />
        ))}
        <CanvasWireHits wires={geo.wires} picked={wireSel} />
        {onConnect && (
          <svg className={wireStyles.svg} aria-hidden="true">
            <path ref={linkRef} className={styles.link} />
          </svg>
        )}
      </>
    ),
    [groups, geo, slots, hot, wireSel, joins, placed, sel, onConnect],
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
      onPointerUp={up}
      onPointerCancel={up}
      onClick={click}
      onKeyDown={key}
      onFocus={focus}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={dragLeave}
      onDrop={drop}
    >
      {ground && <i className={styles.ground} data-ground={ground} aria-hidden="true" style={{ '--gx': `${shown.x}px`, '--gy': `${shown.y}px`, '--gz': shown.zoom } as CSSProperties} />}
      <div ref={worldRef} className={styles.world} data-world="" data-dim={(focusWires && sel != null && geo.boxes.has(sel)) || undefined} style={{ transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.zoom})` }}>
        {world}
      </div>
      {legend && legend.length > 0 && <Legend items={legend} box={legendRef} />}
      {look === 'editor' && (
        <div className={styles.ctl} data-dock="">
          {zoomBar}
        </div>
      )}
      <div className={styles.dock} data-dock="">
        <CanvasMinimap look={look} items={placed} view={shown} size={size} selected={sel} />
        {look === 'tree' && zoomBar}
      </div>
    </div>
  );
}
