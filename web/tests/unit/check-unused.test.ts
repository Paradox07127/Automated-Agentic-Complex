// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { diff, entries } from '../../scripts/check-unused.mjs';

describe('check-unused', () => {
  it('turns a knip report into sorted file and export entries, one per name', () => {
    const report = {
      issues: [
        { file: 'src/b.ts', exports: [{ name: 'later' }], types: [{ name: 'Shape' }], nsExports: [{ name: 'later' }] },
        { file: 'src/a.ts', files: [{ name: 'src/a.ts' }], exports: [], types: [] },
      ],
    };
    expect(entries(report)).toEqual(['src/a.ts', 'src/b.ts: Shape', 'src/b.ts: later']);
  });

  it('fails only what the baseline lacks and lists baseline entries no longer found', () => {
    const r = diff(['src/a.ts', 'src/b.ts: x', 'src/c.ts: y'], ['src/a.ts', 'src/b.ts: x', 'src/gone.ts: z']);
    expect(r.fresh).toEqual(['src/c.ts: y']);
    expect(r.gone).toEqual(['src/gone.ts: z']);
  });
});
