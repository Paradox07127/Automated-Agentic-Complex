import { describe, expect, it } from 'vitest';
import { hoverSide, type Side } from '../../src/surfaces/desktop/water/hover';

const settle = (x: number, width: number, side: Side) => {
  const seen: Side[] = [];
  for (let i = 0; i < 6; i++) seen.push(side = hoverSide({ x, y: 80 }, side, 360, width));
  return seen;
};

describe('the side the drone hovers on', () => {
  // It turned round at every frame.
  it('stays where it is while neither side has room', () => {
    for (const x of [440, 450, 460]) for (const side of ['left', 'right'] as const) expect(new Set(settle(x, 900, side)).size).toBe(1);
  });
  it('does not swing with small steps round the middle', () => {
    let side: Side = 'right', turns = 0;
    for (let i = 0; i < 20; i++) {
      const next = hoverSide({ x: 450 + (i % 2 ? 6 : -6), y: 80 }, side, 360, 900);
      turns += Number(next !== side);
      side = next;
    }
    expect(turns).toBe(0);
  });
  it('changes at the edge of a wide page', () => {
    expect(hoverSide({ x: 1500, y: 80 }, 'right', 360, 1600)).toBe('left');
    expect(hoverSide({ x: 100, y: 80 }, 'left', 360, 1600)).toBe('right');
  });
});
