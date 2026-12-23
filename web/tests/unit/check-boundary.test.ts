import { join } from 'node:path';
import { expect, it } from 'vitest';
import { run } from '../../scripts/check-boundary.mjs';

it('ships no demo data: no production module imports demo code', () => {
  expect(run(join(process.cwd(), 'src'))).toEqual([]);
});
