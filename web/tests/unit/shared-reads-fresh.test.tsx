// Shared query entries (src/data/) that several pages fill: a privacy change drops them, and a page whose own
// first read used to be fresh still reads on mount.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { FACTS_KEY } from '../../src/data/memory';
import { DIAG_STATE } from '../../src/mock/diag';
import { useTurnFacts } from '../../src/pages/chat/useTurnData';
import { useDiagSnap } from '../../src/pages/diag/useDiag';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

/** Installs a fake bridge whose GETs of `path` never answer; returns how many were sent. */
function hangOn(path: string): () => number {
  const fake = createFakeBridge({ surface: 'main' });
  let sent = 0;
  const bridge: AgenticComplexBridge = {
    ...fake,
    agentd: {
      ...fake.agentd,
      request: (method, p, body) => {
        if (method === 'GET' && p === path) {
          sent += 1;
          return new Promise(() => {});
        }
        return fake.agentd.request(method, p, body);
      },
    },
  };
  window.agenticComplex = bridge;
  return () => sent;
}

function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it('a privacy change drops the cached /diag/state', () => {
  const client = new QueryClient();
  let push: (c: { ids: string[] }) => void = () => {};
  resetOnAccessChange(client, (cb) => ((push = cb), () => {}));
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE);
  client.setQueryData(['cmd-palette', true], { facts: ['已删的事实'] });
  push({ ids: ['shot'] });
  expect(client.getQueryData(DIAG_STATE_KEY)).toBeUndefined();
  expect(client.getQueryData(['cmd-palette', true])).toBeUndefined();
});

it('the diag page reads /diag/state on mount and dates a cached one by when it arrived', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(50_000);
  const sent = hangOn('/diag/state');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE, { updatedAt: 20_000 });
  const { result } = renderHook(() => useDiagSnap(true), { wrapper: withClient(client) });
  expect(sent()).toBe(1);
  expect(result.current.at).toBe(20_000);
});

it('the turn inspector reads /memory on mount even when another page filled it', () => {
  const sent = hangOn('/memory');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(FACTS_KEY, { recording: true, facts: [], counts: {} });
  renderHook(() => useTurnFacts(true, null), { wrapper: withClient(client) });
  expect(sent()).toBe(1);
});
