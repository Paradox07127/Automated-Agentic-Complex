// @vitest-environment node
import { expect, it } from 'vitest';
import { sortPending } from '../../src/domain';

it('pending items: approvals about to run out first, then dangerous ones, then less time left, then the longest wait', () => {
  const items = [
    { id: 'q-new', kind: 'question' as const, since: 300 },
    { id: 'q-old', kind: 'question' as const, since: 100 },
    { id: 'a-30', kind: 'approval' as const, seconds_left: 30, since: 200 },
    { id: 'a-danger', kind: 'approval' as const, dangerous: true, seconds_left: 50, since: 250 },
    { id: 'a-10', kind: 'approval' as const, seconds_left: 10, since: 260 },
  ];
  expect(sortPending(items).map((x) => x.id)).toEqual(['a-10', 'a-danger', 'a-30', 'q-old', 'q-new']);
});
