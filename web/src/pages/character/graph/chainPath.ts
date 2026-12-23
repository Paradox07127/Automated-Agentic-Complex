import i18next from '../../../i18n';
import { labelTable } from '../../../features/labelTable';
import { poseGap } from './chainEdit';
import { shortName, type GraphClip, type GraphEdge, type GraphSeg, type MotionGraph } from './graph';
import { secText } from './timing';

/** 1 ≤8 cm, 2 ≤25, 3 ≤40, 4 over 40; 0 unmeasured. */
export const gapBand = (gap: number | null | undefined) =>
  gap == null ? 0 : gap <= 8 ? 1 : gap <= 25 ? 2 : gap <= 40 ? 3 : 4;

export interface Base {
  clip: string;
  family: string;
  hub: boolean;
}

interface Joint {
  gap: number | null;
  blend: number | null;
}

interface PathSeg {
  seg: GraphSeg;
  role: string;
  joint: Joint | null;
}

export interface ChainPath {
  entry: Array<{ base: Base; joint: Joint }>;
  segs: PathSeg[];
  back: Array<{ base: Base; joint: Joint; via: string | null }>;
}

export interface GraphIndex {
  clips: Map<string, GraphClip>;
  edges: Map<string, GraphEdge>;
  /** Clip → the edges that leave it. */
  out: Map<string, GraphEdge[]>;
  /** Base clip → its family. */
  bases: Map<string, Base>;
  /** Bridge clip → the base it ends on. */
  bridges: Map<string, string>;
}

const FAMILY: Record<string, string> = labelTable(['dialog', 'relax', 'overview', 'sit', 'floor'] as const, (id) => i18next.t(`motions:path.family.${id}`));
export const baseLabel = (b: Base) => FAMILY[b.family] ?? b.family;

/** `names`: action id → the name the user gave it. */
export function indexGraph(g: MotionGraph, names: ReadonlyMap<string, string> = new Map()): GraphIndex {
  const named = (u: GraphClip['uses'][number]) => (u.type === 'action' && names.has(u.key ?? '') ? { ...u, name: names.get(u.key!)! } : u);
  const clips = new Map(g.clips.map((c) => [c.name, { ...c, uses: c.uses.map(named) }]));
  const edges = new Map(g.edges.map((e) => [`${e.from}>${e.to}`, e]));
  const bases = new Map<string, Base>();
  for (const c of g.clips) {
    const u = c.uses.find((x) => x.type === 'base');
    if (u?.key) bases.set(c.name, { clip: c.name, family: u.key, hub: !!u.hub });
  }
  const byFamily = new Map([...bases.values()].map((b) => [b.family, b.clip]));
  const bridges = new Map<string, string>();
  for (const c of g.clips) {
    const to = c.uses.find((x) => x.type === 'bridge')?.key?.split('>')[1];
    const base = to ? byFamily.get(to) : undefined;
    if (base) bridges.set(c.name, base);
  }
  const out = new Map<string, GraphEdge[]>();
  for (const e of edges.values()) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
  return { clips, edges, out, bases, bridges };
}

function roleId(seg: GraphSeg, i: number, n: number, stance: GraphClip['stance']): 'loop' | 'once' | 'transition' | 'start' | 'end' | 'middle' {
  if (seg.loop) return 'loop';
  // A lone clip that ends in another posture than it starts in carries her from one to the other.
  if (n === 1) return stance?.start && stance.end && stance.start !== stance.end ? 'transition' : 'once';
  const b = shortName(seg.clip);
  if (/_to_/.test(b)) return 'transition';
  if (/(_|^)start(_\d+)?$/.test(b)) return 'start';
  if (/_end(_\d+)?$/.test(b)) return 'end';
  return i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
}

const hubFirst = <T extends { base: Base }>(xs: T[]) => xs.sort((a, b) => Number(b.base.hub) - Number(a.base.hub));
const joint = (e: GraphEdge, blend?: number | null): Joint => ({ gap: e.gap, blend: e.blend_s ?? blend ?? null });

/** `all` laid out; a joint the graph has no edge for is measured from the poses. */
export function chainPath(g: MotionGraph, ix: GraphIndex, all: GraphSeg[]): ChainPath {
  const into = (from: string, to: GraphSeg) => {
    const e = ix.edges.get(`${from}>${to.clip}`);
    return e ? joint(e, to.blend_in_s) : { gap: poseGap(g, ix, from, to.clip), blend: to.blend_in_s ?? null };
  };
  // A chain that ends on a base comes back to that base; it is not a segment of its own.
  const end = all[all.length - 1]!;
  const rest = all.length > 1 ? ix.bases.get(end.clip) : undefined;
  const segs = rest ? all.slice(0, -1) : all;
  const first = segs[0]!.clip;
  const last = segs[segs.length - 1]!.clip;
  const entry = hubFirst(
    [...ix.bases.values()].flatMap((base) => {
      const e = ix.edges.get(`${base.clip}>${first}`);
      return e && base.clip !== first ? [{ base, joint: joint(e) }] : [];
    }),
  );
  const back = rest
    ? [{ base: rest, joint: into(last, end), via: null }]
    : hubFirst(
        (ix.out.get(last) ?? []).flatMap((e) => {
          const base = ix.bases.get(e.to) ?? ix.bases.get(ix.bridges.get(e.to) ?? '');
          return base && base.clip !== last ? [{ base, joint: joint(e), via: ix.bases.has(e.to) ? null : e.to }] : [];
        }),
      );
  return {
    entry,
    segs: segs.map((seg, i) => ({
      seg,
      role: i18next.t(`motions:path.role.${roleId(seg, i, segs.length, ix.clips.get(seg.clip)?.stance)}`),
      joint: i === 0 ? null : into(segs[i - 1]!.clip, seg),
    })),
    back,
  };
}

export const lengthText = (seg: GraphSeg) =>
  seg.length_s == null ? '—' : seg.loop ? i18next.t('motions:shared.loopTime', { time: secText(seg.length_s) }) : secText(seg.length_s);
