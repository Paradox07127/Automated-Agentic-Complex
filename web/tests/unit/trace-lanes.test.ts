import { describe, expect, it } from 'vitest';
import { causesOf, effectsOf, pack, walkOf, type LaneEvent } from '../../src/pages/trace/lanes';

const ids = (list: LaneEvent[]) => list.map((e) => e.event_id);

describe('the causation walk', () => {
  it('stops at an event outside the stretch and at a loop', () => {
    const a: LaneEvent = { event_id: 'a', trace_id: 't', causation_id: 'b', kind: 'motion.chosen', status: 'ok', producer: 'agentd', t_wall: '2026-11-22T10:00:00-05:00', attrs: {} };
    const b: LaneEvent = { ...a, event_id: 'b', causation_id: 'a' };
    const lone: LaneEvent = { ...a, event_id: 'c', causation_id: 'gone' };
    const loop = walkOf([a, b, lone]);
    expect(ids(causesOf(loop, 'a'))).toEqual(['b']);
    expect(ids(effectsOf(loop, 'a'))).toEqual(['b']);
    expect(causesOf(loop, 'c')).toEqual([]);
  });
});

describe('sub-rows of a lane', () => {
  it('puts a mark with no free sub-row in the one whose last mark is farthest from it', () => {
    expect(pack([0, 0.003, 0.006], 0.01, 2)).toEqual([0, 1, 0]);
  });
});
