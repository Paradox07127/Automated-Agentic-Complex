import { useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useKeptError } from '../../src/data/keptError';
import { WithQuery } from './withQuery';

afterEach(cleanup);

it('keeps the first failure while the read runs again, and drops it for another key or an answer', async () => {
  let answer = (_: string) => {};
  let read = (): Promise<string> => Promise.reject(new Error('down'));
  const { result, rerender } = renderHook(({ id }) => useKeptError(useQuery({ queryKey: [id], queryFn: () => read() })), { initialProps: { id: 'a' }, wrapper: WithQuery });
  await waitFor(() => expect(result.current.isError).toBe(true));
  read = () => new Promise((r) => (answer = r));
  act(() => void result.current.refetch());
  await waitFor(() => expect(result.current.isFetching).toBe(true));
  expect([result.current.isError, result.current.isPending, result.current.error?.message]).toEqual([true, false, 'down']);
  rerender({ id: 'b' });
  expect([result.current.isError, result.current.error]).toEqual([false, null]);
  await act(async () => answer('read'));
  await waitFor(() => expect([result.current.data, result.current.error]).toEqual(['read', null]));
});
