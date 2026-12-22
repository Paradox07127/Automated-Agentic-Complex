import { describe, expect, it } from 'vitest';
import { keepRecent } from '../../src/surfaces/desktop/bubble/recent';

// The ids the bubble and the status column remember (lines seen, thoughts gone, cards put away, screen reads lit) while
// their page stays up for the whole run.

describe('keepRecent', () => {
  it('keeps the newest 64, the one added again counting as new', () => {
    let ids: ReadonlySet<string> = new Set();
    for (let i = 0; i < 200; i += 1) ids = keepRecent(ids, `line:${i}`);
    expect(ids.size).toBe(64);
    expect([...ids][0]).toBe('line:136');
    ids = keepRecent(ids, 'line:136', 'card:x');
    expect([...ids].slice(-2)).toEqual(['line:136', 'card:x']);
    expect([...ids][0]).toBe('line:138');
    expect(ids.size).toBe(64);
  });
});
