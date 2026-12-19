// The motion graph as canvas nodes and wires, one graph group at a time: its triggers on the left, the stances its chains
// are entered from, each chain as a row of segments, and the stance it comes back to. A posture break between two clips is
// a gap node the user fills with a transition.
import type { MotionPoolEntry } from '../../../bridge';
import i18next from '../../../i18n';
import { labelTable } from '../../../features/labelTable';
import type { CanvasPort, CanvasTone, CanvasWireState } from '../../../ui/canvas';
import { proposedSegs, withJoints } from './chainEdit';
import type { ChainEdit } from '../../../bridge';
import { chainPath, type Base, type ChainPath, type GraphIndex } from './chainPath';
import { groupName, shortName, type GraphSeg, type MotionGraph } from './graph';
import { backOf, junctions, postureBreaksText, type Junction } from './joints';
import { danceChain } from './library';
import type { Pool } from './pools';
import { rangeText } from './timing';

export type GraphRef =
  | { kind: 'trigger'; pool: Pool }
  | { kind: 'base'; base: Base }
  /** `brokenIn`: a missing transition stands before it. */
  | { kind: 'seg'; chain: string; index: number; count: number; seg: GraphSeg; role: string; brokenIn: boolean }
  /** `index` is where a transition goes in the chain: 0 is before its first segment, which a chain does not take. */
  | { kind: 'gap'; chain: string; junction: Junction; index: number }
  | { kind: 'back'; chain: string; back: ChainPath['back'][number] | null };

export interface GraphNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ports: { in: CanvasPort[]; out: CanvasPort[] };
  ref: GraphRef;
}

export interface GraphWire {
  from: string;
  to: string;
  state: CanvasWireState;
  /** The pose it carries, on joined wires. */
  tone?: CanvasTone;
  /** The joint's measured gap, on pose wires; undefined on trigger wires. */
  gap?: number | null;
  /** The chain and the joint a pose wire stands for. */
  chain?: string;
  junction?: Junction;
}

export interface GraphLayout {
  nodes: GraphNode[];
  wires: GraphWire[];
  /** One frame per chain of two or more segments. */
  frames: Array<{ id: string; chain: string; members: string[]; segs: number }>;
}

export const SIZE = {
  trigger: { w: 124, h: 50 },
  base: { w: 108, h: 80 },
  seg: { w: 108, h: 66 },
  gap: { w: 108, h: 66 },
  back: { w: 96, h: 22 },
} as const;
const COL = 140;
const ROW = 110;
const TOP = 36;
const X_CHAIN = 140;
/** Room above a stance in the left column, for the wires that leave it upward. */
const BASE_ROOM = 36;
const TRIGGER_ROOM = 14;
/** Extra room before the end of a hard wire, whose slot names the jump. */
const HARD_ROOM = 96;
/** Pose ports sit level on every clip; the trigger port near the top. */
const POSE_Y = 44;
const SIGNAL_Y = 11;

const SIT = new Set(['sit']);
const FLOOR = new Set(['floor', 'lie']);
export const toneOf = (stance: string | undefined): CanvasTone | undefined =>
  stance == null ? undefined : SIT.has(stance) ? 'green' : FLOOR.has(stance) ? 'violet' : 'blue';
export const STANCE: Record<string, string> = labelTable(['stand', 'sit', 'floor', 'lie', 'boss'] as const, (id) => i18next.t(`motions:loop.stance.${id}`));
export const stanceWord = (s: string | undefined) => (s == null ? '—' : (STANCE[s] ?? s));

const pose = (id: string, stance: string | undefined, y = POSE_Y): CanvasPort => {
  const tone = toneOf(stance);
  return { id, y, label: stanceWord(stance), ...(tone ? { tone } : {}) };
};

const WHEN: Record<string, string> = labelTable(['sit', 'floor', 'lie', 'boss'] as const, (id) => i18next.t(`motions:loop.when.${id}`));

/** The event pools agentd draws from (protocol/C3-host-ipc/event-pools.json), without their posture suffix. */
const EVENT: Record<string, string> = labelTable(
  [
    'character.enter',
    'click.cheek',
    'click.chest',
    'click.face',
    'click.hand',
    'click.head',
    'click.repeat',
    'click.single',
    'click.waist',
    'drag.land',
    'drag.lift',
    'look.left',
    'look.right',
    'pat.head',
    'pinch.annoyed',
    'pinch.cheek',
    'present.snap',
    'rest.sleep',
    'session.approval',
    'session.background',
    'session.done',
    'session.error',
    'session.input',
    'session.stale',
    'session.subagent',
    'session.thinking',
    'session.tool',
    'user.greet',
    'user.hover',
  ] as const,
  (id) => i18next.t(`motions:pool.event.${id}`),
);

const ACTIVITY: Record<string, string> = labelTable(['relax', 'sleep', 'yawn', 'fidget', 'think', 'wait', 'react', 'welcome_back', 'seat'] as const, (id) =>
  i18next.t(`motions:pool.activity.${id}`),
);
const KIND: Record<string, string> = labelTable(['intent', 'speech'] as const, (id) => i18next.t(`motions:pool.kind.${id}`));

/** A trigger's name: an idle tier's number, or its posture when not standing; else what sets it off, its group's title when it is the group's own pool; a posture's own pool adds its stance. */
export function triggerName(p: Pool, groupTitle: (id: string) => string): string {
  if (p.kind === 'tier') {
    return p.posture === 'stand'
      ? i18next.t('motions:graph.tierName', { n: /^idle\.t(\d+)$/.exec(p.key)?.[1] ?? '?' })
      : i18next.t('motions:graph.tierWhen', { when: WHEN[p.posture] ?? stanceWord(p.posture) });
  }
  const base = p.key.split('@')[0]!;
  const name =
    (p.kind === 'event' ? EVENT[base] : p.kind === 'activity' ? ACTIVITY[base] : undefined) ??
    (base === p.group ? groupTitle(p.group) : KIND[p.kind] ? `${KIND[p.kind]} ${base}` : base);
  return p.key.includes('@') ? `${name} │ ${stanceWord(p.posture)}` : name;
}

/** When a trigger first draws, as its node says it: an idle tier's first draw; an event pool's posture; null when the pack names neither. */
export function triggerWhen(p: Pool): string | null {
  if (p.after_s) return i18next.t('motions:loop.after', { range: rangeText(p.after_s) });
  return WHEN[p.posture] ?? null;
}

/** The graph groups that hold a trigger or start a chain, in the graph's order. */
export function viewsOf(g: MotionGraph, pools: Pool[]): Array<{ id: string; title: string }> {
  const clips = new Map(g.clips.map((c) => [c.name, c]));
  const used = new Set([...pools.map((p) => p.group), ...Object.keys(g.chains).flatMap((k) => (danceChain(g, k) ? [] : [clips.get(k)?.group ?? '']))]);
  return g.groups.filter((x) => used.has(x.id)).map((x) => ({ id: x.id, title: groupName(g, x.id) }));
}

/** The chains of a view: the triggers' entries, then the chains whose first clip is in the group. */
export function chainsOf(g: MotionGraph, pools: Pool[], view: string, entriesOf: (p: Pool) => MotionPoolEntry[]): string[] {
  const out: string[] = [];
  const add = (k: string) => {
    if (g.chains[k] && !danceChain(g, k) && !out.includes(k)) out.push(k);
  };
  for (const p of pools.filter((x) => x.group === view)) for (const e of entriesOf(p)) add(e.clip);
  const clips = new Map(g.clips.map((c) => [c.name, c]));
  for (const k of Object.keys(g.chains).sort()) if (clips.get(k)?.group === view) add(k);
  return out;
}

const segPorts = (signal: boolean, start: string | undefined, end: string | undefined) => ({
  in: [...(signal ? [{ id: 's', label: i18next.t('motions:graph.trigger'), y: SIGNAL_Y }] : []), pose('i', start)],
  out: [pose('o', end)],
});

/** Lays out `view`: the edits shown as the chains will be, the pools as the draft has them. */
export function layoutView(
  g: MotionGraph,
  ix: GraphIndex,
  pools: Pool[],
  view: string,
  edits: ChainEdit[],
  entriesOf: (p: Pool) => MotionPoolEntry[],
): GraphLayout {
  const triggers = pools.filter((p) => p.group === view);
  const chains = chainsOf(g, pools, view, entriesOf);
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];
  const frames: GraphLayout['frames'] = [];
  const baseIds = new Map<string, string>();
  /** The row each stance is first entered from. */
  const baseRow = new Map<string, number>();
  const rowOf = new Map<string, { r: number; y: number; first: string }>();
  const stanceOf = (clip: string) => ix.clips.get(clip)?.stance;

  chains.forEach((key, r) => {
    const y = TOP + r * ROW;
    const segs = proposedSegs(g, ix, key, edits);
    const path = chainPath(withJoints(g, ix, segs.map((s) => s.clip)), key, segs);
    const js = junctions(g, ix, key, edits);
    const entry = js.find((j) => j.where === 'entry');
    const inner = js.filter((j) => j.where === 'inner');
    const exit = js.find((j) => j.where === 'exit');
    const broken = (j: Junction | undefined) => !!j && j.flags.includes(postureBreaksText());
    const hardAt = (j: Junction | undefined) => !!j && j.gap != null && j.flags.length > 0 && !broken(j);
    let x = X_CHAIN;
    // The end the next wire leaves from, and the joint it carries.
    let tail: string | null = null;
    // The tail leaves a gap: what comes next is missing a transition.
    let afterGap = false;
    const link = (to: string, j: Junction | undefined) => {
      if (!tail) return;
      const hard = hardAt(j);
      const [id, port] = tail.split(':');
      const tone = nodes.find((n) => n.id === id)?.ports.out.find((p) => p.id === port)?.tone;
      wires.push({ from: tail, to, state: hard ? 'hard' : 'lit', ...(!hard && tone ? { tone } : {}), gap: j?.gap ?? null, chain: key, ...(j ? { junction: j } : {}) });
    };
    const gap = (j: Junction, index: number) => {
      const id = `gap/${key}/${j.from}/${j.to}`;
      nodes.push({ id, x, y, ...SIZE.gap, ports: { in: [pose('i', stanceOf(j.from)?.end)], out: [pose('o', stanceOf(j.to)?.start)] }, ref: { kind: 'gap', chain: key, junction: j, index } });
      if (tail) wires.push({ from: tail, to: `${id}:i`, state: 'missing', chain: key });
      tail = `${id}:o`;
      afterGap = true;
      x += COL;
    };
    const missing = (to: string) => {
      wires.push({ from: tail!, to, state: 'missing', chain: key });
    };

    if (path.entry[0] && entry) {
      const b = path.entry[0].base;
      let id = baseIds.get(b.clip);
      if (!id) {
        id = `base/${b.clip}`;
        baseIds.set(b.clip, id);
        baseRow.set(id, r);
        nodes.push({ id, x: 0, y, ...SIZE.base, ports: { in: [pose('i', stanceOf(b.clip)?.start)], out: [pose('o', stanceOf(b.clip)?.end)] }, ref: { kind: 'base', base: b } });
      }
      tail = `${id}:o`;
    }
    const members: string[] = [];
    const seen = new Map<string, number>();
    path.segs.forEach((s, i) => {
      const j = i === 0 ? entry : inner[i - 1];
      if (broken(j)) gap(j!, i);
      const n = seen.get(s.seg.clip) ?? 0;
      seen.set(s.seg.clip, n + 1);
      const id = `seg/${key}/${s.seg.clip}/${n}`;
      const st = stanceOf(s.seg.clip);
      if (tail && hardAt(j)) x += HARD_ROOM;
      // A clip of her own played once, entered without a gap, has no third line (GraphNodes): its node is shorter.
      const short = !s.seg.loop && !afterGap && (ix.clips.get(s.seg.clip)?.origin ?? 'game') !== 'game';
      nodes.push({ id, x, y, w: SIZE.seg.w, h: short ? SIZE.seg.h - 8 : SIZE.seg.h, ports: segPorts(i === 0, st?.start, st?.end), ref: { kind: 'seg', chain: key, index: i, count: path.segs.length, seg: s.seg, role: s.role, brokenIn: afterGap } });
      if (afterGap) missing(`${id}:i`);
      else link(`${id}:i`, j);
      tail = `${id}:o`;
      afterGap = false;
      members.push(id);
      x += COL;
      if (i === 0) rowOf.set(key, { r, y, first: id });
    });
    if (broken(exit)) gap(exit!, path.segs.length);
    const backId = `back/${key}`;
    const back = backOf(ix, path, g.chains[key]!);
    if (tail && back && hardAt(exit)) x += HARD_ROOM;
    nodes.push({ id: backId, x, y: y + POSE_Y - SIZE.back.h / 2, ...SIZE.back, ports: { in: [pose('i', stanceOf(back?.base.clip ?? '')?.start, SIZE.back.h / 2)], out: [] }, ref: { kind: 'back', chain: key, back: back ?? null } });
    if (back) {
      if (afterGap) missing(`${backId}:i`);
      else link(`${backId}:i`, exit);
    }
    if (members.length > 1) frames.push({ id: `frame/${key}`, chain: key, members, segs: members.length });
  });

  // The left column, top to bottom by the row each serves: a row's triggers, then the stances first entered there.
  const column: Array<{ row: number; node: GraphNode }> = [];
  triggers.forEach((p) => {
    const id = `trigger/${p.kind}/${p.key}`;
    const firstRow = entriesOf(p).map((e) => rowOf.get(e.clip)).find((x) => x != null);
    const node: GraphNode = { id, x: 0, y: 0, ...SIZE.trigger, ports: { in: [], out: [{ id: 'o', label: i18next.t('motions:graph.trigger'), y: SIZE.trigger.h / 2 }] }, ref: { kind: 'trigger', pool: p } };
    nodes.push(node);
    column.push({ row: firstRow?.r ?? chains.length, node });
    for (const e of entriesOf(p)) {
      const row = rowOf.get(e.clip);
      if (row) wires.push({ from: `${id}:o`, to: `${row.first}:s`, state: 'off' });
    }
  });
  for (const n of nodes) if (n.ref.kind === 'base') column.push({ row: baseRow.get(n.id)!, node: n });
  const rank = (n: GraphNode) => (n.ref.kind === 'trigger' ? 0 : 1);
  column.sort((a, b) => a.row - b.row || rank(a.node) - rank(b.node));
  let bottom = -Infinity;
  for (const { row, node } of column) {
    const base = node.ref.kind === 'base';
    node.y = Math.max(TOP + row * ROW + (base ? -7 : -6), bottom + (base ? BASE_ROOM : TRIGGER_ROOM));
    bottom = node.y + node.h;
  }
  return { nodes, wires, frames };
}

/** A clip's name for people: the manual action's name it plays as, else its name without the character prefix. */
export function clipName(g: MotionGraph, clip: string): string {
  return g.clips.find((c) => c.name === clip)?.uses.find((u) => u.type === 'action' && u.name)?.name ?? shortName(clip);
}
