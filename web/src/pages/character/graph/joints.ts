import { poseGap } from './chainEdit';
import { chainPath, type ChainPath, type GraphIndex } from './chainPath';
import type { MotionGraph } from './graph';

const MATCH_CM = 8;
const HARD_CM = 40;

export interface Junction {
  from: string;
  to: string;
  gap: number | null;
  blend: number | null;
  /** `gap`: the posture breaks, a transition is missing; `hard`: it cuts. */
  fault: 'gap' | 'hard' | null;
  where: 'entry' | 'inner' | 'exit';
}

const SIT = new Set(['sit', 'floor', 'lie']);
const posture = (s: string | undefined) => (s == null ? null : SIT.has(s) ? 'sit' : 'stand');

export function chainJoints(g: MotionGraph, ix: GraphIndex, key: string): { path: ChainPath; back: ChainPath['back'][number] | undefined; junctions: Junction[] } {
  const path = chainPath(g, ix, g.chains[key]!);
  const first = path.segs[0]!.seg.clip;
  const last = path.segs[path.segs.length - 1]!.seg.clip;
  const pairs: Array<Omit<Junction, 'fault'>> = [];
  const entry = path.entry[0];
  if (entry) pairs.push({ from: entry.base.clip, to: first, ...entry.joint, where: 'entry' });
  path.segs.forEach((s, i) => {
    if (i > 0) pairs.push({ from: path.segs[i - 1]!.seg.clip, to: s.seg.clip, ...s.joint!, where: 'inner' });
  });
  const back = path.back[0];
  if (back) pairs.push({ from: last, to: back.via ?? back.base.clip, ...back.joint, where: 'exit' });
  const joints = pairs.map((j) => {
    const a = posture(ix.clips.get(j.from)?.stance?.end);
    const b = posture(ix.clips.get(j.to)?.stance?.start);
    const breaks = a && b && a !== b && ix.edges.get(`${j.from}>${j.to}`)?.kind !== 'seat';
    return { ...j, fault: breaks ? ('gap' as const) : (j.gap ?? 0) > HARD_CM ? ('hard' as const) : null };
  });
  return { path, back, junctions: joints };
}

interface Ghost {
  clip: string;
  gap: number;
  at: number;
}

/** The clips whose first pose is within MATCH_CM of where one of `clips` is left, the nearest first. */
export function ghosts(g: MotionGraph, ix: GraphIndex, clips: string[]): Ghost[] {
  const inChain = new Set(clips);
  const last = clips.length - 1;
  const sources = [last, ...clips.flatMap((c, i) => (ix.clips.get(c)?.loop && i !== last ? [i] : []))];
  const outs: Ghost[] = [];
  for (const c of g.clips) {
    if (inChain.has(c.name) || !g.poses?.[c.name]) continue;
    let best: Ghost | null = null;
    for (const i of sources) {
      const gap = poseGap(g, ix, clips[i]!, c.name);
      if (gap != null && (best == null || gap < best.gap)) best = { clip: c.name, gap, at: i };
    }
    if (best && best.gap <= MATCH_CM) outs.push(best);
  }
  return outs.sort((a, b) => a.gap - b.gap || (a.clip < b.clip ? -1 : 1));
}
