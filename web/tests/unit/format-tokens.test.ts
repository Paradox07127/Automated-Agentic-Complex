import { describe, expect, it } from 'vitest';
import { formatTokens } from '../../src/domain';

describe('formatTokens', () => {
  it('shows a count under 1000 as itself, a small thousands count with one decimal, and rounds up into M', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(320)).toBe('320');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(128_000)).toBe('128k');
    expect(formatTokens(999_999)).toBe('1M');
    expect(formatTokens(1_500_000)).toBe('1.5M');
  });
});
