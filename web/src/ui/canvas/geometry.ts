// Pure geometry of the node canvas: port points, wire curves, any-of joins, group frames, the fitted view and pointer zoom.
// World units are CSS pixels at zoom 1; a view maps world to screen as screen = world * zoom + (x, y).

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasRect extends CanvasPoint {
  w: number;
  h: number;
}

/** Pan (screen px) and zoom of the world. */
export interface CanvasView extends CanvasPoint {
  zoom: number;
}

/** Port colour: a pose or kind the caller names; plain ports follow the node's state. */
export type CanvasTone = 'accent' | 'blue' | 'green' | 'orange' | 'violet' | 'white';

export interface CanvasPort {
  /** Name the wires refer to as `node:port`. */
  id: string;
  label?: string;
  tone?: CanvasTone;
  /** Centre, world px below the node's top; spaced evenly down the side when not given. */
  y?: number;
}

/**
 * lit: the prerequisite is met; off: grey dashes; missing: red dashes and an empty slot (a missing transition); hard:
 * orange dashes (the ends do not meet, the pose jumps). A tree's: lit, both ends run; ready, its source runs and its end is
 * off; wait, its end is on and its source does not run; off, neither.
 */
export type CanvasWireState = 'lit' | 'off' | 'missing' | 'hard' | 'ready' | 'wait';

/** warn: on, but it cannot be used; wait: on, but a prerequisite is off (both a tree's only). */
export type CanvasNodeState = 'lit' | 'off' | 'lock' | 'warn' | 'wait';

export interface CanvasNodeBox extends CanvasRect {
  id: string;
  /** Left (in) and right (out) ports, top to bottom; one of each when not given. */
  ports?: { in?: CanvasPort[]; out?: CanvasPort[] };
  /** lit (on; a pill's ring turns yellow), off (grey), lock (a prerequisite is missing), and a tree's warn and wait; off when not given. */
  state?: CanvasNodeState;
  /** A tree's: how far right of the node its wires start, clear of its state mark. */
  edge?: number;
}

/** A wire between `node`, `node:port` or join ids. */
interface CanvasWireEnds {
  from: string;
  to: string;
}

/** "Any one of": every `ins` wire ends at a diamond, every `outs` wire leaves it. */
export interface CanvasJoinEnds {
  id: string;
  ins: string[];
  outs: string[];
  /** Diamond centre left of the leftmost output, world px; -44 when not given. */
  dx?: number;
}

interface CanvasGroupMembers {
  id: string;
  members: string[];
}

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 2;
export const JOIN_HALF = 10;
const DEFAULT_PORTS: { in: CanvasPort[]; out: CanvasPort[] } = { in: [{ id: 'in' }], out: [{ id: 'out' }] };

export const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

const nodeOf = (end: string) => end.split(':')[0] ?? end;

export const portsOf = (box: CanvasNodeBox) => ({ in: box.ports ? (box.ports.in ?? []) : DEFAULT_PORTS.in, out: box.ports ? (box.ports.out ?? []) : DEFAULT_PORTS.out });

/** Centre of port `index` of `count` on one side: `y` below the top, else spaced evenly down the node. */
function portPoint(box: CanvasRect, side: 'in' | 'out', index: number, count: number, y?: number): CanvasPoint {
  return { x: side === 'in' ? box.x : box.x + box.w, y: box.y + (y ?? (box.h * (index + 1)) / (count + 1)) };
}

/** How far a backward wire's handles drop below its ends. */
const BACK_DROP = 60;

/**
 * Handles of the cubic from a to b: horizontal, reaching half the gap and at least 24; when b lies left of a they also
 * drop below the ends, so the wire loops under the two nodes instead of running through them.
 */
function wireHandles(a: CanvasPoint, b: CanvasPoint): [CanvasPoint, CanvasPoint] {
  const d = Math.max(24, Math.abs(b.x - a.x) / 2);
  const k = b.x < a.x ? BACK_DROP : 0;
  return [
    { x: a.x + d, y: a.y + k },
    { x: b.x - d, y: b.y + k },
  ];
}

function wirePath(a: CanvasPoint, b: CanvasPoint): string {
  const [c1, c2] = wireHandles(a, b);
  return `M${a.x},${a.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${b.x},${b.y}`;
}

function wireMid(a: CanvasPoint, b: CanvasPoint): CanvasPoint {
  const [c1, c2] = wireHandles(a, b);
  return { x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8, y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8 };
}

const midY = (r: CanvasRect) => r.y + r.h / 2;

/** Diamond centre: `dx` left of the leftmost output; level with a single output, else midway over all ends. */
function joinPoint(ins: CanvasRect[], outs: CanvasRect[], dx = -44): CanvasPoint {
  const x = Math.min(...outs.map((b) => b.x)) + dx;
  const ys = [...ins, ...outs].map(midY);
  const y = outs.length === 1 ? midY(outs[0]!) : (Math.min(...ys) + Math.max(...ys)) / 2;
  return { x, y };
}

const outX = (n: CanvasNodeBox) => n.x + n.w + (n.edge ?? 0);

/** A tree's diamond: level with its first output, midway from the inputs left of it. */
function treeJoin(ins: CanvasNodeBox[], outs: CanvasRect[]): CanvasPoint {
  const left = Math.min(...outs.map((b) => b.x));
  const right = Math.max(...ins.map(outX).filter((x) => x < left));
  return { x: Number.isFinite(right) ? Math.round((right + left) / 2) : left - 44, y: midY(outs[0]!) };
}

/** Room round a frame's members, px: the top keeps the title clear. */
export interface CanvasFramePad {
  side: number;
  top: number;
  bottom: number;
}

/** tree: an area frame with its title inside; editor: a chain frame with a 20 px title strip on its top edge. */
export const FRAME_PAD: Record<'tree' | 'editor', CanvasFramePad> = { tree: { side: 14, top: 36, bottom: 14 }, editor: { side: 12, top: 28, bottom: 16 } };

export function groupFrame(members: CanvasRect[], pad: CanvasFramePad): CanvasRect {
  const b = boundsOf(members);
  return { x: b.x - pad.side, y: b.y - pad.top, w: b.w + pad.side * 2, h: b.h + pad.top + pad.bottom };
}

export function boundsOf(rects: CanvasRect[]): CanvasRect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(...rects.map((b) => b.x));
  const y = Math.min(...rects.map((b) => b.y));
  return { x, y, w: Math.max(...rects.map((b) => b.x + b.w)) - x, h: Math.max(...rects.map((b) => b.y + b.h)) - y };
}

const centre = (b: CanvasRect, size: { w: number; h: number }, zoom: number): CanvasView => ({
  x: (size.w - b.w * zoom) / 2 - b.x * zoom,
  y: (size.h - b.h * zoom) / 2 - b.y * zoom,
  zoom,
});

/** The scale that fits `b` into `size` less `pad` on each side. */
const fitScale = (b: CanvasRect, size: { w: number; h: number }, pad: number) => Math.min((size.w - pad * 2) / Math.max(b.w, 1), (size.h - pad * 2) / Math.max(b.h, 1));

/** The view that shows every rect inside `size` less `pad`, centred. */
export function fitView(rects: CanvasRect[], size: { w: number; h: number }, pad = 32): CanvasView {
  const b = boundsOf(rects);
  return centre(b, size, clampZoom(fitScale(b, size, pad)));
}

/** fitView without the zoom limits, for the minimap. */
export function fitBox(rects: CanvasRect[], size: { w: number; h: number }, pad: number): CanvasView {
  const b = boundsOf(rects);
  return centre(b, size, fitScale(b, size, pad));
}

/** Zoom to `zoom` (clamped) keeping the world point under screen point `at` in place. */
export function zoomAt(view: CanvasView, zoom: number, at: CanvasPoint): CanvasView {
  const z = clampZoom(zoom);
  const wx = (at.x - view.x) / view.zoom;
  const wy = (at.y - view.y) / view.zoom;
  return { x: at.x - wx * z, y: at.y - wy * z, zoom: z };
}

/** The smallest pan that brings `rect` (world) fully into `size` with `pad` to spare; the same view when it is in. */
export function revealView(view: CanvasView, rect: CanvasRect, size: { w: number; h: number }, pad = 24): CanvasView {
  // What is larger than the view shows its start.
  const shift = (lo: number, hi: number, span: number) => (lo < pad || hi - lo > span - 2 * pad ? pad - lo : hi > span - pad ? span - pad - hi : 0);
  const sx = rect.x * view.zoom + view.x;
  const sy = rect.y * view.zoom + view.y;
  const dx = shift(sx, sx + rect.w * view.zoom, size.w);
  const dy = shift(sy, sy + rect.h * view.zoom, size.h);
  return dx === 0 && dy === 0 ? view : { ...view, x: view.x + dx, y: view.y + dy };
}

export interface CanvasWireGeom extends CanvasWireEnds {
  /** `from>to`. */
  id: string;
  state: CanvasWireState;
  tone?: CanvasTone | undefined;
  label?: string | undefined;
  d: string;
  /** A tree's: the plug where it enters a node, a short thick stroke. */
  cap?: string | undefined;
  mid: CanvasPoint;
}

export interface CanvasLayout {
  nodes: Map<string, CanvasNodeBox>;
  boxes: Map<string, CanvasRect>;
  joins: Map<string, { at: CanvasPoint; lit: boolean }>;
  /** Wires into and out of every join, then the direct wires, in that order. */
  wires: CanvasWireGeom[];
  frames: Map<string, CanvasRect>;
}

const isLit = (nodes: ReadonlyMap<string, CanvasNodeBox>, joins: ReadonlyMap<string, { lit: boolean }>, end: string) => nodes.get(nodeOf(end))?.state === 'lit' || joins.get(end)?.lit === true;

interface Resolved {
  nodes: Map<string, CanvasNodeBox>;
  boxes: Map<string, CanvasRect>;
  joins: Map<string, { at: CanvasPoint; lit: boolean }>;
  tree: boolean;
}

/** Node and diamond boxes, joins in list order so a join may take an earlier one as an input. */
export function resolve(nodes: CanvasNodeBox[], joins: CanvasJoinEnds[], tree: boolean): Resolved {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const boxes = new Map<string, CanvasRect>(nodes.map((n) => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h }]));
  const out = new Map<string, { at: CanvasPoint; lit: boolean }>();
  for (const j of joins) {
    const pick = (ids: string[]) => ids.flatMap((e) => boxes.get(nodeOf(e)) ?? []);
    const outs = pick(j.outs);
    if (outs.length === 0) continue;
    const at = tree ? treeJoin(j.ins.flatMap((e) => byId.get(e) ?? []), outs) : joinPoint(pick(j.ins), outs, j.dx);
    out.set(j.id, { at, lit: j.ins.some((e) => isLit(byId, out, e)) });
    boxes.set(j.id, { x: at.x - JOIN_HALF, y: at.y - JOIN_HALF, w: JOIN_HALF * 2, h: JOIN_HALF * 2 });
  }
  return { nodes: byId, boxes, joins: out, tree };
}

/** Screen point of a wire end: a named port, the side's first port, or a diamond tip. */
function endPoint(r: Resolved, end: string, side: 'in' | 'out'): CanvasPoint | null {
  const [id = end, port] = end.split(':');
  const j = r.joins.get(id);
  if (j) return { x: j.at.x + (side === 'out' ? JOIN_HALF : -JOIN_HALF), y: j.at.y };
  const n = r.nodes.get(id);
  if (!n) return null;
  const list = portsOf(n)[side];
  const i = Math.max(0, port === undefined ? 0 : list.findIndex((p) => p.id === port));
  if (list.length === 0) return { x: side === 'in' ? n.x : n.x + n.w, y: n.y + n.h / 2 };
  return portPoint(n, side, i, list.length, list[i]?.y);
}

export interface CanvasWireSpec extends CanvasWireEnds {
  state?: CanvasWireState;
  /** Colour of the wire while lit (a pose); the accent when not given. */
  tone?: CanvasTone;
  /** Accessible name; a wire with one can be focused and selected. */
  label?: string;
}

type ListedWire = CanvasWireEnds & Pick<CanvasWireGeom, 'state' | 'tone' | 'label'>;

/** Every wire the canvas draws: each join's in and out wires (lit when their source is; a tree lists its own), then `wires`. */
function wireList(joins: CanvasJoinEnds[], wires: CanvasWireSpec[], r: Resolved): ListedWire[] {
  const fromJoins = (r.tree ? [] : joins).flatMap((j) => [
    ...j.ins.map((from) => ({ from, to: j.id, state: isLit(r.nodes, r.joins, from) ? ('lit' as const) : ('off' as const) })),
    ...j.outs.map((to) => ({ from: j.id, to, state: r.joins.get(j.id)?.lit ? ('lit' as const) : ('off' as const) })),
  ]);
  return [...fromJoins, ...wires.map((w) => ({ from: w.from, to: w.to, state: w.state ?? 'off', tone: w.tone, label: w.label }))];
}

/** Room between a wire that passes a node and that node. */
const LANE = 5;

/** A plug's length, and the most a tree's wire rounds its corners by. */
const CAP = 6, BEND = 14;

/** Through `pts` with round corners. Two corners share the stretch between them; the last one leaves a plug's length straight. */
function bent(pts: CanvasPoint[]): string {
  const len = (a: CanvasPoint, b: CanvasPoint) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const toward = (a: CanvasPoint, b: CanvasPoint, by: number) => `${a.x + Math.sign(b.x - a.x) * by} ${a.y + Math.sign(b.y - a.y) * by}`;
  return pts.map((q, i) => {
    const p = pts[i - 1], n = pts[i + 1];
    if (!p) return `M${q.x} ${q.y}`;
    if (!n) return `L${q.x} ${q.y}`;
    const before = len(p, q) / (i === 1 ? 1 : 2), after = i === pts.length - 2 ? len(q, n) - CAP : len(q, n) / 2;
    const by = Math.max(0, Math.min(BEND, before, after));
    return `L${toward(q, p, by)}Q${q.x} ${q.y} ${toward(q, n, by)}`;
  }).join('');
}

/** A tree's wire: straight stretches that turn halfway between two columns; one that passes a column goes between its nodes, not under them. */
function treePath({ from, to }: CanvasWireEnds, r: Resolved): CanvasPoint[] | null {
  const a = r.nodes.get(from), b = r.nodes.get(to), leaves = r.joins.get(from), enters = r.joins.get(to);
  const p = a ? { x: outX(a), y: midY(a) } : leaves && { x: leaves.at.x + JOIN_HALF, y: leaves.at.y };
  if (!p) return null;
  if (enters) {
    const { x, y } = enters.at;
    return p.y === y ? [p, { x: x - JOIN_HALF, y }] : [p, { x, y: p.y }, { x, y: y + Math.sign(p.y - y) * JOIN_HALF }];
  }
  if (!b) return null;
  const q = { x: b.x, y: midY(b) };
  const passed = [...r.nodes.values()].filter((n) => n !== a && n !== b && n.x < q.x && n.x + n.w > p.x);
  const free = (y: number) => passed.every((n) => y <= n.y - LANE || y >= n.y + n.h + LANE);
  if (p.y === q.y && free(p.y)) return [p, q];
  const x1 = Math.round((p.x + Math.min(q.x, ...passed.map((n) => n.x))) / 2);
  if (passed.length === 0) return [p, { x: x1, y: p.y }, { x: x1, y: q.y }, q];
  const lanes = [p.y, q.y, ...passed.flatMap((n) => [n.y - LANE, n.y + n.h + LANE])].filter(free);
  const y = lanes.reduce((best, l) => (Math.abs(l - q.y) < Math.abs(best - q.y) ? l : best), lanes[0] ?? q.y);
  const x2 = Math.round((Math.max(...passed.map(outX)) + q.x) / 2);
  return [p, { x: x1, y: p.y }, { x: x1, y }, { x: x2, y }, { x: x2, y: q.y }, q];
}

/** Stretches along one line, those that touch made one: two dashed lines over each other would fill each other's gaps. */
function stretches(list: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of list.map(([a, b]): [number, number] => [Math.min(a, b), Math.max(a, b)]).sort((m, n) => m[0] - n[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The dashed lines from node `id` to each of `others`: straight down between two neighbours of a column, else along a rail
 * right of the left one; a line ends at the frame its end is in.
 */
export function linkPath(id: string, others: string[], geo: Pick<CanvasLayout, 'nodes' | 'frames'>, groups: CanvasGroupMembers[]): string {
  const down = new Map<number, Array<[number, number]>>(), across = new Map<number, Array<[number, number]>>();
  const add = (m: typeof down, at: number, a: number, b: number) => m.set(at, [...(m.get(at) ?? []), [a, b]]);
  const all = [...geo.nodes.values()];
  const rail = (x: number) => Math.round((x + Math.min(x + 60, ...[...all, ...geo.frames.values()].map((b) => b.x).filter((left) => left > x))) / 2);
  const self = geo.nodes.get(id);
  for (const other of self ? others.flatMap((o) => geo.nodes.get(o) ?? []) : []) {
    const [p, q] = [self!, other].sort((a, b) => a.x - b.x || a.y - b.y) as [CanvasNodeBox, CanvasNodeBox];
    if (q.x - p.x < p.w / 2) {
      const [u, l] = p.y < q.y ? [p, q] : [q, p];
      const x = u.x + Math.round(u.w * 0.75);
      if (!all.some((n) => n !== u && n !== l && n.x < x && n.x + n.w > x && n.y > u.y && n.y < l.y)) {
        add(down, x, u.y + u.h, l.y);
        continue;
      }
      const at = rail(Math.max(outX(p), outX(q)));
      add(down, at, midY(p), midY(q));
      add(across, midY(p), outX(p), at);
      add(across, midY(q), outX(q), at);
      continue;
    }
    const at = rail(outX(p));
    const frame = groups.find((g) => g.members.includes(q.id) && !g.members.includes(p.id));
    add(down, at, midY(p), midY(q));
    add(across, midY(p), outX(p), at);
    add(across, midY(q), at, (frame && geo.frames.get(frame.id)?.x) ?? q.x);
  }
  return [
    ...[...down].flatMap(([x, list]) => stretches(list).map(([a, b]) => `M${x} ${a}V${b}`)),
    ...[...across].flatMap(([y, list]) => stretches(list).map(([a, b]) => `M${a} ${y}H${b}`)),
  ].join('');
}

export function wireGeom(w: ListedWire, r: Resolved): CanvasWireGeom | null {
  if (r.tree) {
    const pts = treePath(w, r), end = pts?.at(-1);
    return pts && end ? { ...w, id: `${w.from}>${w.to}`, d: bent(pts), cap: r.nodes.has(w.to) ? `M${end.x - CAP} ${end.y}H${end.x}` : undefined, mid: pts[pts.length >> 1]! } : null;
  }
  const a = endPoint(r, w.from, 'out');
  const b = endPoint(r, w.to, 'in');
  if (!a || !b) return null;
  return { ...w, id: `${w.from}>${w.to}`, d: wirePath(a, b), mid: wireMid(a, b) };
}

export function layout(nodes: CanvasNodeBox[], joins: CanvasJoinEnds[], wires: CanvasWireSpec[], groups: CanvasGroupMembers[], pad: CanvasFramePad, tree: boolean): CanvasLayout {
  const r = resolve(nodes, joins, tree);
  const frames = new Map<string, CanvasRect>();
  for (const g of groups) {
    const m = g.members.flatMap((id) => r.boxes.get(id) ?? []);
    if (m.length > 0) frames.set(g.id, groupFrame(m, pad));
  }
  return { nodes: r.nodes, boxes: r.boxes, joins: r.joins, wires: wireList(joins, wires, r).flatMap((w) => wireGeom(w, r) ?? []), frames };
}

/** Wires drawn bold while `selected` is: its own, and through a join every wire on the far side of it. */
export function hotWires(wires: CanvasWireEnds[], joins: CanvasJoinEnds[], selected: string | null): Set<string> {
  const hot = new Set<string>();
  if (selected == null) return hot;
  const byId = new Map(joins.map((j) => [j.id, j]));
  const has = (ends: string[]) => ends.some((e) => nodeOf(e) === selected);
  for (const w of wires) {
    const a = nodeOf(w.from);
    const b = nodeOf(w.to);
    // A wire between two joins counts as an input of the one it enters.
    const into = byId.get(b);
    const outOf = byId.get(a);
    const far = into ? has(into.outs) : outOf ? has(outOf.ins) : false;
    if (a === selected || b === selected || far) hot.add(`${w.from}>${w.to}`);
  }
  return hot;
}

/** What moves with node `id`: joins it feeds or is fed by (and joins downstream of those), their wires and its own, and its groups. */
export function related(id: string, wires: CanvasWireEnds[], joins: CanvasJoinEnds[], groups: CanvasGroupMembers[]) {
  const moved = new Set([id]);
  const js = new Set<string>();
  for (const j of joins) {
    if ([...j.ins, ...j.outs].some((e) => moved.has(nodeOf(e)))) {
      js.add(j.id);
      moved.add(j.id);
    }
  }
  return {
    joins: js,
    wires: new Set(wires.filter((w) => moved.has(nodeOf(w.from)) || moved.has(nodeOf(w.to))).map((w) => `${w.from}>${w.to}`)),
    groups: new Set(groups.filter((g) => g.members.some((m) => moved.has(m))).map((g) => g.id)),
  };
}
