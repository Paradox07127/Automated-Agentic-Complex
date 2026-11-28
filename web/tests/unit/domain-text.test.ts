// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ellipsize, formatTokens } from '../../src/domain';

describe('ellipsize', () => {
  it('cuts after max code points and appends …', () => {
    expect(ellipsize('abcdef', 3)).toBe('abc…');
    expect(ellipsize('abc', 3)).toBe('abc');
    expect(ellipsize('😀😀😀', 2)).toBe('😀😀…');
  });
});

describe('formatTokens', () => {
  it('writes 12k and 1.5M', () => {
    expect(formatTokens(12_000)).toBe('12k');
    expect(formatTokens(1_500_000)).toBe('1.5M');
    expect(formatTokens(1_000_000)).toBe('1M');
  });
});
