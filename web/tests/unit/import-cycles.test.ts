// The web modules import each other without a load-time cycle (tools/qa/import_cycles.mjs).
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cycles } from '../../../tools/qa/import_cycles.mjs';

it('src has no load-time import cycle', () => {
  expect(cycles(join(__dirname, '../../src'))).toEqual([]);
});
