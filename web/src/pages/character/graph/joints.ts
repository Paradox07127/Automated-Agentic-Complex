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
}

/** The clips whose first pose is within MATCH_CM of where `clips[index]` is left, the nearest first; none after a clip that neither loops nor ends the chain. */
export function ghosts(g: MotionGraph, ix: GraphIndex, clips: string[], index: number): Ghost[] {
  const from = clips[index]!;
  if (index !== clips.length - 1 && !ix.clips.get(from)?.loop) return [];
  const outs: Ghost[] = [];
  for (const { name } of g.clips) {
    const gap = clips.includes(name) ? null : poseGap(g, ix, from, name);
    if (gap != null && gap <= MATCH_CM) outs.push({ clip: name, gap });
  }
  return outs.sort((a, b) => a.gap - b.gap || (a.clip < b.clip ? -1 : 1));
}
