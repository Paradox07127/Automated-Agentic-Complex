// The motion editor's joints as plain data: a proposal's joints with their problems, and the clips within 8 cm that could follow a chain.
import { describe, expect, it } from 'vitest';
import type { ChainEdit } from '../../src/bridge';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { junctions } from '../../src/pages/character/graph/joints';
import { layoutView } from '../../src/pages/character/graph/layout';
import { packEntries, poolsOf } from '../../src/pages/character/graph/pools';

const IDLE = 'idle_a';
const PONDER = 'ponder_start';
const PONDER_LOOP = 'ponder_loop';
const PONDER_END = 'ponder_end';
const PAT = 'pat_a';
const WAVE = 'wave_a';

const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });
const G0 = MOTION_GRAPH as unknown as MotionGraph;
const graph = (extra: Partial<MotionGraph> = {}) => ({ ...G0, ...extra });

describe('衔接', () => {
  it('marks a joint whose posture breaks and one far enough to cut hard', () => {
    const SIT = 'sit_think_loop';
    const poses = { [PONDER]: { start: pose(0), end: pose(5) }, [PONDER_LOOP]: { start: pose(6), end: pose(9) }, [PONDER_END]: { start: pose(7), end: pose(0) }, [SIT]: still(6), [WAVE]: still(60) };
    const g = graph({
      poses,
      clips: [...G0.clips, { name: SIT, group: 'session.thinking', loop: true, length_s: 2, stance: { start: 'sit', end: 'sit' }, uses: [] }],
    });
    const ix = indexGraph(g);
    const sit: ChainEdit[] = [{ op: 'replace', chain: PONDER, index: 1, clip: SIT }];
    expect(junctions(g, ix, PONDER, sit).map((j) => [j.where, j.from, j.to, j.gap, j.flags])).toEqual([
      ['entry', IDLE, PONDER, 12, []],
      ['inner', PONDER, SIT, 1, ['姿态不匹配']],
      ['inner', SIT, PONDER_END, 1, ['姿态不匹配']],
      ['exit', PONDER_END, IDLE, 30, []],
    ]);
    const far = junctions(g, ix, PONDER, [{ op: 'replace', chain: PONDER, index: 2, clip: WAVE }]);
    expect(far.find((j) => j.to === WAVE)).toMatchObject({ gap: 54, flags: ['存在跳切'] });
  });

  it('draws the return the check measures when the clip a chain now ends on has none of its own', () => {
    const SPIN = 'spin_gen_a';
    const g = graph();
    const ix = indexGraph(g);
    const edits: ChainEdit[] = [{ op: 'insert', chain: PAT, index: 1, clip: SPIN }];
    expect(junctions(g, ix, PAT, edits).find((j) => j.where === 'exit')).toMatchObject({ from: SPIN, to: IDLE });
    const l = layoutView(g, ix, poolsOf(g), 'click', edits, packEntries);
    const back = l.nodes.find((n) => n.ref.kind === 'back' && n.ref.chain === PAT)!;
    expect(back.ref.kind === 'back' && back.ref.back?.base.clip).toBe(IDLE);
    expect(l.wires.some((w) => w.to === `${back.id}:i` && w.chain === PAT)).toBe(true);
  });
});
