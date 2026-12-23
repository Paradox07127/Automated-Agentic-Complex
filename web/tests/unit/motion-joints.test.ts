// The motion editor's joints as plain data: a proposal's joints with their problems.
import { describe, expect, it } from 'vitest';
import type { ChainEdit } from '../../src/bridge';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { chainJoints } from '../../src/pages/character/graph/joints';
import { IDLE, PONDER, PONDER_END, PONDER_LOOP, pose, still, WAVE } from './graphPage';

const G0 = MOTION_GRAPH as unknown as MotionGraph;

describe('衔接', () => {
  it('marks a joint whose posture breaks and one far enough to cut hard', () => {
    const SIT = 'sit_think_loop';
    const poses = { [PONDER]: { start: pose(0), end: pose(5) }, [PONDER_LOOP]: { start: pose(6), end: pose(9) }, [PONDER_END]: { start: pose(7), end: pose(0) }, [SIT]: still(6), [WAVE]: still(60) };
    const g = {
      ...G0,
      poses,
      clips: [...G0.clips, { name: SIT, group: 'session.thinking', loop: true, length_s: 2, stance: { start: 'sit', end: 'sit' }, uses: [] }],
    };
    const ix = indexGraph(g);
    const sit: ChainEdit[] = [{ op: 'replace', chain: PONDER, index: 1, clip: SIT }];
    expect(chainJoints(g, ix, PONDER, sit).junctions.map((j) => [j.where, j.from, j.to, j.gap, j.fault])).toEqual([
      ['entry', IDLE, PONDER, 12, null],
      ['inner', PONDER, SIT, 1, 'gap'],
      ['inner', SIT, PONDER_END, 1, 'gap'],
      ['exit', PONDER_END, IDLE, 30, null],
    ]);
    const far = chainJoints(g, ix, PONDER, [{ op: 'replace', chain: PONDER, index: 2, clip: WAVE }]).junctions;
    expect(far.find((j) => j.to === WAVE)).toMatchObject({ gap: 54, fault: 'hard' });
  });
});
