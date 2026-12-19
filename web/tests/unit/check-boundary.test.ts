import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../../scripts/check-boundary.mjs';

describe('check-boundary', () => {
  it('finds no production import of demo code in src, and no sprite kit URL or selector outside src/ui', () => {
    expect(run(join(process.cwd(), 'src'))).toEqual([]);
  });
});
