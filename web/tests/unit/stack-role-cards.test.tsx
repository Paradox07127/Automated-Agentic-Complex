import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { waitFor } from '@testing-library/react';

// Fake bridge onCards error push.

document.documentElement.dataset.surface = 'stack';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = '';
  delete window.agenticComplex;
});

describe('onCards error push', () => {
  it('the fake hands an {error} payload to onError, as the native shim does', async () => {
    window.location.hash = '#/?demo=offline';
    const bridge = createFakeBridge({ surface: 'stack' });
    const cb = vi.fn();
    const onError = vi.fn();
    bridge.stack.onCards(cb, onError);
    await waitFor(() => expect(onError).toHaveBeenCalledWith({ code: 'offline', detail: '后台已断开' }));
    expect(cb).not.toHaveBeenCalled();
  });
});
