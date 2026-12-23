import type { ChainEdit, ChainProblem } from '../../../bridge';
import type { GraphIndex } from './chainPath';
import { reasonText } from './chainReasons';
import type { MotionGraph } from './graph';
import { chainJoints, type Junction } from './joints';
import { danceChain } from './library';

export interface GraphProblem {
  kind: 'gap' | 'hard' | 'refused';
  chain: string | null;
  junction?: Junction;
  text?: string;
}

interface GraphCheck {
  problems: GraphProblem[];
  fine: number;
}

export function checkGraph(g: MotionGraph, ix: GraphIndex, edits: ChainEdit[]): GraphCheck {
  const problems: GraphProblem[] = [];
  let fine = 0;
  for (const key of Object.keys(g.chains).filter((k) => !danceChain(ix, k))) {
    for (const j of chainJoints(g, ix, key, edits).junctions) {
      if (j.fault) problems.push({ kind: j.fault, chain: key, junction: j });
      else fine += 1;
    }
  }
  // Missing transitions first: a chain with one does not play.
  problems.sort((a, b) => Number(a.kind !== 'gap') - Number(b.kind !== 'gap'));
  return { problems, fine };
}

export const refusals = (found: ChainProblem[], edits: ChainEdit[]): GraphProblem[] =>
  found.map((p) => {
    const e = p.edit == null ? undefined : edits[p.edit];
    return { kind: 'refused', chain: e && 'chain' in e ? e.chain : null, text: reasonText(p.reason) };
  });
