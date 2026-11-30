// A diag stream `state` item outranks a `GET /diag/state` that was still on its way when it came.
import { QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE_KEY, pushDiagState } from '../../src/data/diag';
import type { WireDiagState } from '../../src/domain/wire';

it('keeps the pushed state when an older read lands after it', async () => {
  const client = createQueryClient();
  let answer: (s: WireDiagState) => void = () => {};
  const observer = new QueryObserver(client, { queryKey: DIAG_STATE_KEY, queryFn: () => new Promise<WireDiagState>((r) => { answer = r; }) });
  const off = observer.subscribe(() => {});
  pushDiagState(client, JSON.stringify({ seq: 2, observation: { paused: true } }));
  answer({ observation: { paused: false } } as unknown as WireDiagState);
  await new Promise((r) => setTimeout(r, 0));
  expect(client.getQueryData(DIAG_STATE_KEY)).toEqual({ observation: { paused: true } });
  expect(client.getQueryState(DIAG_STATE_KEY)).toMatchObject({ status: 'success', error: null });
  off();
});
