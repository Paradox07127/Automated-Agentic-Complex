import { cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

it('a privacy change drops the cached /diag/state', () => {
  const client = createQueryClient();
  let push: (c: { ids: string[] }) => void = () => {};
  resetOnAccessChange(client, (cb) => ((push = cb), () => {}));
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE);
  client.setQueryData(['cmd-palette', true], { facts: ['已删的事实'] });
  push({ ids: ['shot'] });
  expect(client.getQueryData(DIAG_STATE_KEY)).toBeUndefined();
  expect(client.getQueryData(['cmd-palette', true])).toBeUndefined();
});

it('a change outside the privacy rows keeps the cached reads', () => {
  const client = createQueryClient();
  let push: (c: { ids: string[] }) => void = () => {};
  resetOnAccessChange(client, (cb) => ((push = cb), () => {}));
  client.setQueryData(DIAG_STATE_KEY, DIAG_STATE);
  client.setQueryData(['cmd-palette', true], { facts: ['留着的事实'] });
  push({ ids: ['voiceProvider', 'kernel'] });
  expect(client.getQueryData(DIAG_STATE_KEY)).toEqual(DIAG_STATE);
  expect(client.getQueryData(['cmd-palette', true])).toEqual({ facts: ['留着的事实'] });
});
