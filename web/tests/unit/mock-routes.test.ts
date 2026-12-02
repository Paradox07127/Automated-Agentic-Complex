import { describe, expect, it } from 'vitest';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { mockRoutes } from '../../src/mock';

describe('mock routes', () => {
  it('registers each method + path only once', () => {
    const seen = new Map<string, number>();
    for (const r of [...exampleRoutes, ...mockRoutes]) {
      const key = `${r.method} ${r.path}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    expect([...seen].filter(([, n]) => n > 1).map(([k]) => k)).toEqual([]);
  });
});
