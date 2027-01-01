// The motion editor's joints as plain data: a chain's joints with their problems.
import { describe, expect, it } from 'vitest';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { chainBlocks, stageRun } from '../../src/pages/character/graph/chainBlocks';
import { candidates } from '../../src/pages/character/graph/chainEdit';
import { chainJoints, ghosts } from '../../src/pages/character/graph/joints';
import { IDLE, PONDER, PONDER_END, PONDER_LOOP, pose, still, WAVE } from './graphPage';

const G0 = MOTION_GRAPH as unknown as MotionGraph;

describe('衔接', () => {
  it('marks a joint whose posture breaks and one far enough to cut hard', () => {
    const SIT = 'sit_think_loop';
    const poses = { [PONDER]: { start: pose(0), end: pose(5) }, [PONDER_LOOP]: { start: pose(6), end: pose(9) }, [PONDER_END]: { start: pose(7), end: pose(0) }, [SIT]: still(6), [WAVE]: still(60) };
    const g = {
      ...G0,
      poses,
      clips: [...G0.clips, { name: SIT, group: 'session.thinking', loop: true, length_s: 2, stance: { start: 'sit', end: 'sit' }, title: SIT, fixed: false, note: '', tags: [], prop: false }],
    };
    const ix = indexGraph(g);
    const played = (clips: string[]) => chainJoints({ ...g, chains: { [PONDER]: clips.map((clip) => ({ clip })) } }, ix, PONDER).junctions;
    expect(played([PONDER, SIT, PONDER_END]).map((j) => [j.where, j.from, j.to, j.gap, j.fault])).toEqual([
      ['entry', IDLE, PONDER, 12, null],
      ['inner', PONDER, SIT, 1, 'gap'],
      ['inner', SIT, PONDER_END, 1, 'gap'],
      ['exit', PONDER_END, IDLE, 30, null],
    ]);
    expect(played([PONDER, PONDER_LOOP, WAVE]).find((j) => j.to === WAVE)).toMatchObject({ gap: 54, fault: 'hard' });
  });

  it('offers a clip after every segment it follows closely, not only after the closest', () => {
    const g = { ...G0, poses: { [PONDER]: still(30), [PONDER_LOOP]: still(6), [PONDER_END]: still(3), [WAVE]: still(2) } };
    const after = (at: number) => ghosts(g, indexGraph(g), [PONDER, PONDER_LOOP, PONDER_END], at).map((x) => [x.clip, x.gap]);
    expect([after(0), after(1), after(2)]).toEqual([[], [[WAVE, 4]], [[WAVE, 1]]]);
  });

  it('measures a clip put before a segment against that segment, and one in its place against the next', () => {
    const g = { ...G0, poses: { [PONDER]: still(0), [PONDER_LOOP]: still(6), [PONDER_END]: still(20), [WAVE]: still(5) } };
    expect(candidates(g, indexGraph(g), [PONDER, PONDER_LOOP, PONDER_END], 1).find((x) => x.clip === WAVE)).toEqual({ clip: WAVE, insert: 5, replace: 15 });
  });
});

describe('舞台播放的片段', () => {
  const SIT_DOWN = 'sit_down_a';
  const SIT = 'sit_a';
  const SIT_UP = G0.chains[SIT_DOWN]!.at(-1)!.clip;
  const held = (hold: number, chain = G0.chains[SIT_DOWN]!, length = 3) => {
    const g = { ...G0, chains: { ...G0.chains, [SIT_DOWN]: chain.map((s) => (s.hold_range_s ? { ...s, length_s: length, hold_range_s: [hold, hold] as [number, number] } : s)) } };
    const blocks = chainBlocks(g, indexGraph(g), SIT_DOWN, {}).blocks;
    const run = stageRun(blocks);
    return { block: blocks.find((b) => b.clip === SIT)!, next: blocks.find((b) => b.clip === SIT_UP)!, run, ...run.sequence };
  };
  const rounds = (clips: string[]) => clips.filter((c) => c === SIT).length;

  it('plays a held loop in whole rounds for as long as she holds it, joined without a blend', () => {
    const s = held(7);
    expect([s.block.time, rounds(s.clips)]).toEqual([9, 3]);
    const first = s.clips.indexOf(SIT);
    expect(s.blend_s.slice(first - 1, first + 3)).toEqual([0.25, 0, 0, 0.3]);
    expect(rounds(held(6).clips)).toBe(2);
  });

  it('sends no more clips than the stage takes, still counts the whole hold, and has her past it when the stage is', () => {
    const { block, next, run, clips, blend_s } = held(300);
    expect([clips.length, blend_s.length, block.time]).toEqual([32, 31, 300]);
    const begun = block.at + rounds(clips) * 3;
    for (const [s, x] of [[block.at, block.at], [(block.at + begun) / 2, block.at + 150], [begun, next.at]] as const) expect(run.at(s)).toBeCloseTo(x);
    expect(run.at(run.time)).toBeCloseTo(next.at + run.time - begun);
    const long = Array.from({ length: 40 }, () => G0.chains[SIT_DOWN]!).flat();
    expect(held(3, long).clips).toHaveLength(32);
  });

  it('goes on blending into a loop shorter than the blend', () => {
    const s = held(0.4, undefined, 0.1);
    const first = s.clips.indexOf(SIT);
    expect(s.blend_s.slice(first - 1, first + 3).map((b) => +b.toFixed(3))).toEqual([0.25, 0.15, 0.05, 0]);
  });

  it('blends into a clip of the game as the game does, whatever is stored for it', () => {
    const into = (clip: string) => chainBlocks(G0, indexGraph(G0), SIT_DOWN, { [SIT]: 1, heart_a: 1 }).blocks.find((b) => b.clip === clip)!.blend;
    expect([into(SIT), into('heart_a')]).toEqual([0.25, 1]);
  });
});
