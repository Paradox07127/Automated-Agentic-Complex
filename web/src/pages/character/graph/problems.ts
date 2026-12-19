// 检查: every joint of every chain that breaks the posture (a missing transition) or cuts hard, under the structure edits.
import type { ChainEdit, ChainProblem } from '../../../bridge';
import type { GraphIndex } from './chainPath';
import { reasonText } from './chainReasons';
import type { MotionGraph } from './graph';
import { hardText, junctions, postureBreaksText, type Junction } from './joints';
import { danceChain } from './library';

export interface GraphProblem {
  kind: 'gap' | 'hard' | 'refused';
  chain: string | null;
  junction?: Junction;
  /** In the display language: a refusal's reason. */
  text?: string;
}

export interface GraphCheck {
  problems: GraphProblem[];
  /** Joints with no problem. */
  fine: number;
}

export function checkGraph(g: MotionGraph, ix: GraphIndex, edits: ChainEdit[]): GraphCheck {
  const problems: GraphProblem[] = [];
  let fine = 0;
  for (const key of Object.keys(g.chains).filter((k) => !danceChain(g, k))) {
    for (const j of junctions(g, ix, key, edits)) {
      if (j.flags.includes(postureBreaksText())) problems.push({ kind: 'gap', chain: key, junction: j });
      else if (j.flags.includes(hardText())) problems.push({ kind: 'hard', chain: key, junction: j });
      else fine += 1;
    }
  }
  // Missing transitions first: a chain with one does not play.
  problems.sort((a, b) => Number(a.kind !== 'gap') - Number(b.kind !== 'gap'));
  return { problems, fine };
}

/** avatar.motionChain's problems, each on the chain its edit changes. */
export const refusals = (found: ChainProblem[], edits: ChainEdit[]): GraphProblem[] =>
  found.map((p) => {
    const e = p.edit == null ? undefined : edits[p.edit];
    return { kind: 'refused', chain: e && 'chain' in e ? e.chain : null, text: reasonText(p.reason) };
  });
