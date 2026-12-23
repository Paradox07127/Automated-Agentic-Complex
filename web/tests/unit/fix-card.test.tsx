import { expect, it } from 'vitest';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { OPS } from '../../src/features/fix';

it('every fix of the error table that runs something can run', () => {
  const ops = Object.values((errors as FailureTable).actions).flatMap((a) => (a.kind === 'op' ? [a.target] : []));
  expect(ops.filter((t) => !(t in OPS))).toEqual([]);
});
