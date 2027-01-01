import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../Icon';
import { CanvasGroup, placeFrame, type CanvasGroupProps } from './CanvasGroup';
import { CanvasJoin, joinAt } from './CanvasJoin';
import { CanvasLegendKey, CanvasLegendSample } from './CanvasLegendKey';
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
  linkPath,
  related,
  resolve,
  revealView,
  wireGeom,
  zoomAt,
  type CanvasFramePad,
  type CanvasJoinEnds,
  type CanvasLayout,
  type CanvasNodeState,
  type CanvasPoint,
  type CanvasRect,
  type CanvasTone,
  type CanvasView,
  type CanvasWireSpec,
  type CanvasWireState,
} from './geometry';
import { at, toneStyle } from './tone';
import styles from './Canvas.module.css';

export type CanvasNodeSpec = Omit<CanvasNodeProps, 'selected' | 'tree' | 'near' | 'far'>;

/**
 * A wire between `node`, `node:port` or join ids, known as `from>to`; `slot` sits on its midpoint (a transition's name
 * and length). Only a wire with a `label` can be selected.
 */
export interface CanvasWire extends CanvasWireSpec {
  slot?: ReactNode;
}

/** An any-one join; its wires come from `ins` and `outs`, lit when a source is lit. A tree lists them in `wires` and gives `state`. */
export interface CanvasJoinSpec extends CanvasJoinEnds {
  label: string;
  state?: CanvasWireState;
}

/** A legend entry: a wire sample, the join diamond, a trigger's square port, the lock mark, a port colour, or a tree's node mark or link line. */
export interface CanvasLegendItem {
  mark: CanvasWireState | 'join' | 'trigger' | 'lock' | 'link' | `node:${CanvasNodeState}` | CanvasTone;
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
  /** A tree's: pairs of nodes that go together without one needing the other, drawn for the node pointed at or selected. */
  links?: ReadonlyArray<readonly [string, string]>;
  /** Room round a frame's members; the look's own when not given. */
  framePad?: CanvasFramePad;
  /** Something dragged in from outside was dropped at `point` (world); the canvas lights up while it is dragged over. */
  onDropItem?: (point: CanvasPoint, data: DataTransfer) => void;
  /** A node's new position, at the end of a drag or per arrow key. */
  onMove: (moves: Record<string, CanvasPoint>) => void;
  /** 整理: puts the default positions back. */
  onArrange: () => void;
  legend: CanvasLegendItem[];
  /**
   * tree (default): the game's tech tree, its positions laid out for this very canvas; a legend key and a zoom bar at the bottom right. editor:
   * dashed chain frames, the zoom as chips at the top left, a flat legend bar, the minimap alone at the bottom right.
   */
  look?: 'tree' | 'editor';
}

const HOME: CanvasView = { x: 0, y: 0, zoom: 1 };
/** One empty default for wires, joins and groups, so the layout memos keep their deps across renders. */
const NONE: never[] = [];
const SHAPE_MARKS = new Set(['lit', 'missing', 'hard', 'trigger']);
const STEP = 8;
const KEYS: Record<string, [number, number]> = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] };
/** A wheel or pinch burst ends after this many ms without an event. */
const WHEEL_IDLE = 200;

type Drag =
  | { kind: 'node'; pointer: number; id: string; sx: number; sy: number; from: CanvasPoint; last: CanvasPoint; moved: boolean; paint?: (p: CanvasPoint | null) => void }
  | { kind: 'pan'; pointer: number; sx: number; sy: number; from: CanvasView; moved: boolean; wire: string | null };
/** Kept clear of the editor's legend row, for the minimap. */
const MAP_ROOM = 156;
/** Room kept between the editor's fit and the legend along the bottom: the legend's own inset. */
const LEGEND_GAP = 16;
/** The tree's fit: the margin round the frames, and the height kept clear for the keys along the bottom. */
const FIT_PAD = 16;
const DOCK_ROW = 46;
/** The part of a tree that its keys do not cover. */
const clearOf = (size: { w: number; h: number }) => ({ w: size.w, h: size.h - DOCK_ROW });
const revealInTree = (view: CanvasView, rect: CanvasRect, size: { w: number; h: number }) => revealView(view, rect, clearOf(size), FIT_PAD);

function EditorMark({ it }: { it: CanvasLegendItem }) {
  if (it.mark === 'lock') return <Icon name="lock" size={12} />;
  const shape = SHAPE_MARKS.has(it.mark);
  return <i className={styles.mark} data-mark={shape ? it.mark : 'tone'} data-tone={shape ? it.tone : undefined} style={toneStyle(shape ? it.tone : (it.mark as CanvasTone))} />;
}

/** The editor's legend in one row; `folded`, a round key opens it and the row stays, unseen, to be measured. */
function Legend({ items, box, folded }: { items: CanvasLegendItem[]; box: Ref<HTMLDivElement>; folded: boolean }) {
  return (
    <div ref={box} className={styles.legend} data-dock="" data-legend="" data-folded={folded || undefined}>
      {items.map((it) => (
        <span key={it.label} className={styles.entry}>
          {it.sep && <i className={styles.sep} />}
          <EditorMark it={it} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

/**
 * Writes one dragged node's position onto it and onto the joins, wires and frames that move with it, straight to the DOM:
 * a drag frame re-renders nothing. `null` puts back the rendered geometry.
 */
function painter(world: HTMLElement, id: string, nodes: CanvasNodeSpec[], joins: CanvasJoinEnds[], groups: CanvasGroupProps[], geo: CanvasLayout, pad: CanvasFramePad, tree: boolean) {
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
    const r = resolve(p ? nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) : nodes, joins, tree);
    node.style.transform = at(p ?? home);
    for (const el of joinEls) {
      const j = r.joins.get(el.dataset.join ?? '');
      if (j) el.style.transform = joinAt(j.at);
    }
    for (const w of wires) {
      const g = wireGeom(w, r);
      if (!g) continue;
      for (const el of wireEls.filter((e) => e.dataset.wire === w.id)) {
        if (el instanceof SVGElement) el.setAttribute('d', (el.dataset.layer === 'cap' && g.cap) || g.d);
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
  links = NONE,
  framePad,
  onDropItem,
  onMove,
  onArrange,
  legend,
  look = 'tree',
}: CanvasProps) {
  const root = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const drag = useRef<(Drag & { listeners: AbortController }) | null>(null);
  const justDragged = useRef(false);
  /** The node picked here last: the focus that comes back to it from its details pans nothing. */
  const picked = useRef<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [legendBox, setLegendBox] = useState({ w: 0, h: 0 });
  const lastSize = useRef(size);
  const [panning, setPanning] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [over, setOver] = useState<string | null>(null);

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

  const tree = look === 'tree';
  const pad = framePad ?? FRAME_PAD[look];
  const geo = useMemo(() => layout(nodes, joins, wires, groups, pad, tree), [nodes, joins, wires, groups, pad, tree]);
  const active = (tree ? over : null) ?? sel;
  const hot = useMemo(() => hotWires(geo.wires, joins, active), [geo, joins, active]);
  const near = useMemo(() => new Set(links.flatMap(([a, b]) => (a === active ? [b] : b === active ? [a] : []))), [links, active]);
  // Pointed at, a node keeps its colours with what its wires and links reach; every other one steps back.
  const kept = useMemo(() => over === null ? null : new Set([over, ...near, ...geo.wires.flatMap((w) => (hot.has(w.id) ? [w.from, w.to] : []))]), [over, near, geo, hot]);
  const slots = useMemo(() => new Map(wires.flatMap((w) => (w.slot == null ? [] : [[`${w.from}>${w.to}`, w.slot] as const]))), [wires]);
  const fitAll = () => {
    const all = [...nodes, ...geo.frames.values()];
    if (look === 'editor') return fitView(all, { w: size.w, h: size.h - legendBox.h - LEGEND_GAP });
    const b = boundsOf(all);
    return b.x >= 0 && b.y >= 0 && b.x + b.w <= size.w && b.y + b.h <= size.h ? HOME : fitView(all, clearOf(size), FIT_PAD);
  };
  const fit = () => {
    commitView(fitAll());
    held.current = 'all';
  };
  // A tree opens at 100 %, as it was laid out for this canvas; what does not fit is a pan away.
  const box = sel == null ? undefined : geo.boxes.get(sel);
  const open = () => {
    commitView(box ? revealInTree(HOME, box, size) : HOME);
    held.current = 'open';
  };

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      setLegendBox({ w: legendRef.current?.offsetWidth ?? 0, h: legendRef.current?.offsetHeight ?? 0 });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (legendRef.current) ro.observe(legendRef.current);
    return () => ro.disconnect();
  }, [look]);

  useLayoutEffect(() => {
    const before = lastSize.current;
    lastSize.current = size;
    if (view !== undefined || size.w === 0 || size.h === 0) return;
    if (live == null || held.current !== 'moved') (look === 'editor' || held.current === 'all' ? fit : open)();
    else if (tree && box) {
      const v = liveRef.current;
      if (revealInTree(v, box, before) === v) setView(revealInTree(v, box, size));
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
      // Pinch arrives as a wheel with ctrlKey and zooms, as Ctrl/⌘ + wheel does. Any other wheel pans: Chromium gives a
      // mouse wheel in pixels like a trackpad, so the delta unit cannot tell them apart.
      const unit = e.deltaMode === 0 ? 1 : 33;
      const zooms = e.ctrlKey || e.metaKey;
      el.toggleAttribute('data-wheeling', !zooms);
      if (zooms) {
        const r = el.getBoundingClientRect();
        setView(zoomAt(v, v.zoom * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * unit)) * 0.005), { x: e.clientX - r.left, y: e.clientY - r.top }));
      } else {
        setView({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit });
      }
      clearTimeout(idle);
      idle = setTimeout(() => {
        el.removeAttribute('data-wheeling');
        report.current?.(drag.current?.kind === 'pan' ? drag.current.from : liveRef.current);
      }, WHEEL_IDLE);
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
      if (d.kind === 'node' && worldRef.current) d.paint = painter(worldRef.current, d.id, nodes, joins, groups, geo, pad, tree);
      root.current?.toggleAttribute('data-dragging', d.kind === 'node');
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
    root.current?.removeAttribute('data-dragging');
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

  const point = (e: PointerEvent<HTMLDivElement>) => {
    if (tree && !drag.current) setOver((e.target as Element).closest<HTMLElement>('[data-node]')?.dataset.node ?? null);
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
    picked.current = n.dataset.node ?? null;
    onSelect(picked.current);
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
    const v = (tree ? revealInTree : revealView)(liveRef.current, { ...to, w: cur.w, h: cur.h }, size);
    if (v !== liveRef.current) commitView(v);
  };

  // A node or labelled wire reached by Tab is panned into view; one under the pointer is already in it.
  const focus = (e: FocusEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement | SVGElement;
    const back = picked.current;
    picked.current = null;
    if (back !== null && t.dataset.node === back) return;
    const mid = geo.wires.find((w) => w.id === t.dataset.wire)?.mid;
    const box = t.dataset.node != null ? geo.boxes.get(t.dataset.node) : mid && { x: mid.x - 8, y: mid.y - 8, w: 16, h: 16 };
    if (!box || drag.current || size.w === 0) return;
    const v = (tree ? revealInTree : revealView)(liveRef.current, box, size);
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

  const legendFolded = !tree && legendBox.w > size.w - MAP_ROOM;
  const zoomBar = <CanvasZoomBar look={look} zoom={shown.zoom} onZoom={zoomStep} onArrange={onArrange} onFit={fit} />;

  const world = useMemo(
    () => (
      <>
        {groups.map((g) => {
          const frame = geo.frames.get(g.id);
          return frame ? <CanvasGroup key={g.id} {...g} frame={frame} /> : null;
        })}
        <CanvasWires tree={tree} wires={geo.wires} slots={slots} hot={hot} picked={wireSel} dim={kept !== null} link={active === null || near.size === 0 ? '' : linkPath(active, [...near], geo, groups)} />
        {joins.map((j) => {
          const at = geo.joins.get(j.id);
          return at ? <CanvasJoin key={j.id} id={j.id} label={j.label} center={at.at} lit={at.lit} state={j.state} far={kept !== null && !kept.has(j.id)} /> : null;
        })}
        {nodes.map((n) => (
          <CanvasNode key={n.id} {...n} selected={n.id === sel} tree={tree} near={near.has(n.id)} far={kept !== null && !kept.has(n.id)} />
        ))}
        <CanvasWireHits wires={geo.wires} picked={wireSel} />
      </>
    ),
    [groups, geo, slots, hot, wireSel, joins, nodes, sel, tree, active, near, kept],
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
      onPointerOver={point}
      onPointerLeave={() => setOver(null)}
      onClick={click}
      onKeyDown={key}
      onFocus={focus}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={dragLeave}
      onDrop={drop}
    >
      <i className={styles.ground} aria-hidden="true" style={{ '--gx': `${shown.x}px`, '--gy': `${shown.y}px`, '--gz': shown.zoom } as CSSProperties} />
      <div className={styles.clip}>
        <div ref={worldRef} className={styles.world} data-world="" style={{ transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.zoom})` }}>
          {world}
        </div>
      </div>
      {look === 'editor' && (
        <div className={styles.ctl} data-dock="">
          {zoomBar}
        </div>
      )}
      <div className={styles.foot}>
        {!tree && <Legend items={legend} box={legendRef} folded={legendFolded} />}
        <div className={styles.dock} data-dock="">
          {tree ? (
            <>
              <CanvasLegendKey items={legend} mark={(it) => <CanvasLegendSample mark={it.mark} />} />
              {zoomBar}
            </>
          ) : (
            <>
              {legendFolded && <CanvasLegendKey items={legend} mark={(it) => <EditorMark it={it} />} />}
              <CanvasMinimap items={nodes} view={shown} size={size} selected={sel} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
