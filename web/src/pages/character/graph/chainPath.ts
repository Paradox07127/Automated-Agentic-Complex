// A chain laid out left to right: the stance it is entered from, its segments, the stances it comes back to, and the gap and blend at each joint.
import i18next from '../../../i18n';
import { labelTable } from '../../../features/labelTable';
import { shortName, type GraphClip, type GraphEdge, type GraphSeg, type MotionGraph } from './graph';

/** 1 ≤8 cm, 2 ≤25, 3 ≤40, 4 over 40; 0 unmeasured. */
export type GapBand = 0 | 1 | 2 | 3 | 4;
export const gapBand = (gap: number | null | undefined): GapBand =>
  gap == null ? 0 : gap <= 8 ? 1 : gap <= 25 ? 2 : gap <= 40 ? 3 : 4;

export interface Base {
  clip: string;
  family: string;
  hub: boolean;
}

export interface Joint {
  gap: number | null;
  blend: number | null;
}

export interface PathSeg {
  seg: GraphSeg;
  role: string;
  /** The joint into this segment: from the entry stance for the first. */
  joint: Joint | null;
}

export interface ChainPath {
  key: string;
  entry: Array<{ base: Base; joint: Joint }>;
  segs: PathSeg[];
  /** Where it comes to rest; `via` names the bridge it passes on the way. */
  back: Array<{ base: Base; joint: Joint; via: string | null }>;
}

export interface GraphIndex {
  clips: Map<string, GraphClip>;
  edges: Map<string, GraphEdge>;
  /** Base clip → its family. */
  bases: Map<string, Base>;
  /** Bridge clip → the base it ends on. */
  bridges: Map<string, string>;
}

const FAMILY: Record<string, string> = labelTable(['dialog', 'relax', 'overview', 'sit', 'floor'] as const, (id) => i18next.t(`motions:path.family.${id}`));
export const baseLabel = (b: Base) => FAMILY[b.family] ?? b.family;

export function indexGraph(g: MotionGraph): GraphIndex {
  const clips = new Map(g.clips.map((c) => [c.name, c]));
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
  return { clips, edges, bases, bridges };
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

const role = (ix: GraphIndex, seg: GraphSeg, i: number, n: number) => i18next.t(`motions:path.role.${roleId(seg, i, n, ix.clips.get(seg.clip)?.stance)}`);

const hubFirst = <T extends { base: Base }>(xs: T[]) => xs.sort((a, b) => Number(b.base.hub) - Number(a.base.hub));
const joint = (e: GraphEdge | undefined, blend?: number | null): Joint => ({ gap: e?.gap ?? null, blend: e?.blend_s ?? blend ?? null });

export function chainPath(ix: GraphIndex, key: string, all: GraphSeg[]): ChainPath {
  // A chain that ends on a base comes back to that base; it is not a segment of its own.
  const restsOnBase = all.length > 1 && ix.bases.has(all[all.length - 1]!.clip);
  const segs = restsOnBase ? all.slice(0, -1) : all;
  const first = segs[0]!.clip;
  const last = segs[segs.length - 1]!.clip;
  const entry = hubFirst(
    [...ix.bases.values()].flatMap((base) => {
      const e = ix.edges.get(`${base.clip}>${first}`);
      return e && base.clip !== first ? [{ base, joint: joint(e) }] : [];
    }),
  );
  const back = restsOnBase
    ? [{ base: ix.bases.get(all[all.length - 1]!.clip)!, joint: joint(ix.edges.get(`${last}>${all[all.length - 1]!.clip}`), all[all.length - 1]!.blend_in_s), via: null }]
    : hubFirst(
        [...ix.edges.values()].flatMap((e) => {
          if (e.from !== last) return [];
          const base = ix.bases.get(e.to) ?? ix.bases.get(ix.bridges.get(e.to) ?? '');
          return base && base.clip !== last ? [{ base, joint: joint(e), via: ix.bases.has(e.to) ? null : e.to }] : [];
        }),
      );
  return {
    key,
    entry,
    segs: segs.map((seg, i) => ({
      seg,
      role: role(ix, seg, i, segs.length),
      joint: i === 0 ? null : joint(ix.edges.get(`${segs[i - 1]!.clip}>${seg.clip}`), seg.blend_in_s),
    })),
    back,
  };
}

const sec = (x: number) => i18next.t('motions:shared.sec', { n: x.toFixed(1) });

export const lengthText = (seg: GraphSeg) =>
  seg.length_s == null ? '—' : seg.loop ? i18next.t('motions:shared.loopTime', { time: sec(seg.length_s) }) : sec(seg.length_s);
