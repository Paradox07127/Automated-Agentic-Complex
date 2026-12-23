import { expect, it } from 'vitest';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { FACTS_KEY } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';

it('a privacy change drops what the pages had read of her records', () => {
  const client = createQueryClient();
  let push: (c: { ids: string[] }) => void = () => {};
  resetOnAccessChange(client, (cb) => ((push = cb), () => {}));
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE);
  client.setQueryData(FACTS_KEY, { facts: ['已删的事实'] });
  push({ ids: ['shot'] });
  expect(client.getQueryData(DIAG_STATE_KEY)).toBeUndefined();
  expect(client.getQueryData(FACTS_KEY)).toBeUndefined();
});
