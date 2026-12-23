import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useBriefs } from '../../src/pages/overview/useBriefs';

afterEach(() => {
  delete window.agenticComplex;
});

it.each(['a deleted report', 'a feed reset, which may have missed one'])('%s drops every report text read before', (what) => {
  let onEvent: (e: StreamEvent) => void = () => {};
  let onReload = () => {};
  window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), feed: { subscribe: (e, r) => ((onEvent = e), (onReload = r), () => {}) } };
  const client = createQueryClient();
  client.setQueryData(['observe', 'brief', 'b1'], { id: 'b1', state: 'completed' });
  renderHook(() => useBriefs(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  act(() => (what.startsWith('a deleted') ? onEvent({ event: 'observation_brief', id: null, data: '{"state":"deleted"}' }) : onReload()));
  expect(client.getQueryData(['observe', 'brief', 'b1'])).toBeUndefined();
});
