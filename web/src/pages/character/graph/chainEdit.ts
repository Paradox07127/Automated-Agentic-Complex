import type { ChainEdit } from '../../../bridge';
import type { GraphIndex } from './chainPath';
import type { GraphSeg, MotionGraph } from './graph';

export const BLEND_MAX = 2;
const BLEND_STEP = 0.05;

// Dividing the step count lands on the literal's double (0.3); multiplying by the step drifts off it, and a draft stays dirty.
export const fixBlend = (s: number) => Math.round(Math.min(BLEND_MAX, Math.max(0, s)) / BLEND_STEP) / (1 / BLEND_STEP);

/** pose_family.gap_cm over two aligned poses already in cm: the largest key-bone distance, to 0.1 cm. */
function keyBoneGap(a: number[][], b: number[][]): number {
  const far = a.reduce((m, p, i) => {
    const q = b[i]!;
    return Math.max(m, Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!));
  }, 0);
  return Math.round(far * 10) / 10;
}

/** motion_graph.py measured_gap: from the pose `from` is left (a loop's first frame, else its last) to `to`'s first frame; null unmeasured. */
export function poseGap(g: MotionGraph, ix: GraphIndex, from: string, to: string): number | null {
  const a = g.poses?.[from];
  const b = g.poses?.[to];
  if (!a || !b) return null;
  return keyBoneGap(ix.clips.get(from)?.loop ? a.start : a.end, b.start);
}

/** The hold the proposal gives a clip; undefined when it does not set one. */
export function holdOf(edits: ChainEdit[], clip: string): number | null | undefined {
  const e = edits.find((x) => x.op === 'set' && x.clip === clip && 'hold' in x);
  return e?.op === 'set' ? e.hold : undefined;
}

export function proposedSegs(g: MotionGraph, ix: GraphIndex, key: string, edits: ChainEdit[]): GraphSeg[] {
  const own = g.chains[key]!;
  const clips = own.map((s) => s.clip);
  for (const e of edits) {
    if (e.op === 'replace' && e.chain === key) clips[e.index] = e.clip;
    else if (e.op === 'insert' && e.chain === key) clips.splice(e.index, 0, e.clip);
  }
  return clips.map((clip) => {
    const c = ix.clips.get(clip);
    const seg = own.find((s) => s.clip === clip) ?? { clip, length_s: c?.length_s ?? null, loop: !!c?.loop, blend_in_s: c?.blend_in_s ?? null };
    const hold = holdOf(edits, clip);
    return hold === undefined ? seg : { ...seg, hold_range_s: hold === null ? null : [hold, hold] };
  });
}

interface Candidate {
  clip: string;
  /** Gap from the segment before; null unmeasured. */
  before: number | null;
  /** Gap into the segment after; undefined when there is none. */
  after?: number | null;
}

/** The worse of a candidate's two joints; Infinity when either is unmeasured. */
export const worst = (c: Candidate) => Math.max(c.before ?? Infinity, c.after === undefined ? 0 : (c.after ?? Infinity));

export function candidates(g: MotionGraph, ix: GraphIndex, clips: string[], index: number): Candidate[] {
  const cur = ix.clips.get(clips[index]!);
  const prev = clips[index - 1]!;
  const next = clips[index + 1];
  return g.clips
    .filter(
      (c) =>
        !clips.includes(c.name) &&
        c.stance?.start === cur?.stance?.start &&
        c.stance?.end === cur?.stance?.end &&
        c.family?.start === cur?.family?.start &&
        c.family?.end === cur?.family?.end,
    )
    .map((c): Candidate => ({
      clip: c.name,
      before: poseGap(g, ix, prev, c.name),
      ...(next !== undefined ? { after: poseGap(g, ix, c.name, next) } : {}),
    }))
    .sort((a, b) => worst(a) - worst(b) || (a.clip < b.clip ? -1 : 1));
}

/**
 * The edits with `e` added: a replace of the segment the chain's last edit put in takes that edit's clip instead, and a hold
 * takes the place of the clip's earlier one.
 */
export function addEdit(edits: ChainEdit[], e: ChainEdit): ChainEdit[] {
  if (e.op === 'set') {
    const at = edits.findIndex((x) => x.op === 'set' && x.clip === e.clip);
    return at < 0 ? [...edits, e] : edits.map((x, i) => (i === at ? { ...x, ...e } : x));
  }
  if (e.op === 'replace') {
    const at = edits.findLastIndex((x) => (x.op === 'replace' || x.op === 'insert') && x.chain === e.chain);
    const last = edits[at];
    if (last && 'index' in last && last.index === e.index) return edits.map((x, i) => (i === at ? { ...x, clip: e.clip } : x));
  }
  return [...edits, e];
}
