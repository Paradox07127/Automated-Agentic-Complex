import type { GraphIndex } from './chainPath';
import type { MotionGraph } from './graph';

export const BLEND_MAX = 2;
const BLEND_STEP = 0.05;

// Dividing the step count lands on the literal's double (0.3); multiplying by the step drifts off it.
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
