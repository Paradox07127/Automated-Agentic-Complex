import { describe, expect, it } from 'vitest';
import { fraction, linePath, niceTicks, offsetTickLabel, offsetTicks, usageLevel } from '../../src/charts/scale';

describe('tick calculation', () => {
  it('puts ticks on step multiples inside the range', () => {
    expect(niceTicks(0, 100)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(-0.6, 0.6)).toEqual([-0.5, 0, 0.5]);
    expect(niceTicks(0, 1)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    const t = niceTicks(3, 47);
    expect(t.length).toBeLessThanOrEqual(6);
    for (const v of t) expect(v >= 3 && v <= 47).toBe(true);
  });

  it('labels relative axes in ms/s under a minute and mm:ss above', () => {
    expect(offsetTicks(3100)).toEqual([0, 1000, 2000, 3000]);
    expect(offsetTickLabel(0, 3100)).toBe('0 ms');
    expect(offsetTickLabel(1000, 3100)).toBe('1.0 s');
    expect(offsetTickLabel(120_000, 180_000)).toBe('02:00');
    expect(offsetTicks(180_000).length).toBeLessThanOrEqual(6);
  });

  it('paints an isolated value of a broken line as a zero-length dot', () => {
    expect(linePath([1, null, 5, null, 9], (i) => i, (v) => v)).toBe('M0.0 1.0h0M2.0 5.0h0M4.0 9.0h0');
    expect(linePath([1, 2, null, 4], (i) => i, (v) => v)).toBe('M0.0 1.0L1.0 2.0M3.0 4.0h0');
    expect(linePath([1, null, 3], (i) => i, (v) => v, true)).toBe('M0.0 1.0h0M2.0 3.0h0');
  });

  it('clamps fractions at 0 and 1', () => {
    expect(fraction(0, 200)).toBe(0);
    expect(fraction(231, 200)).toBe(1);
    expect(fraction(-5, 200)).toBe(0);
    expect(fraction(5, 0)).toBe(0);
  });
});

describe('threshold colouring', () => {
  it('uses <70 % ok, 70–90 % high, ≥90 % over', () => {
    expect(usageLevel(0, 200)).toBe('ok');
    expect(usageLevel(139, 200)).toBe('ok');
    expect(usageLevel(140, 200)).toBe('high');
    expect(usageLevel(179, 200)).toBe('high');
    expect(usageLevel(180, 200)).toBe('over');
    expect(usageLevel(231, 200)).toBe('over');
    expect(usageLevel(3, 0)).toBe('ok');
  });
});
