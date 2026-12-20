import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { useRuntimePublic } from '../../src/data/runtime';
import { useFeedback } from '../../src/shell/feedback';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('confirm alarm', () => {
  it('passes the alarm strip to the dialog', () => {
    function Host() {
      const { ask, node } = useFeedback();
      return (
        <>
          <button type="button" onClick={() => ask({ title: '卸载这个角色？', alarm: '卸载后本机的记忆会一起删掉', danger: true, confirmLabel: '卸载', onConfirm: () => {} })}>
            ask
          </button>
          {node}
        </>
      );
    }
    render(<Host />);
    act(() => screen.getByText('ask').click());
    const alarm = document.querySelector('[data-part="alarm"]') as HTMLElement;
    expect(alarm.textContent).toBe('卸载后本机的记忆会一起删掉');
  });
});

describe('useRuntimePublic enabled', () => {
  it('sends no request while disabled', async () => {
    const bridge = getBridge();
    const spy = vi.spyOn(bridge.agentd, 'request');
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useRuntimePublic({ enabled: false }), { wrapper });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(spy).not.toHaveBeenCalled();
    expect(hook.result.current.fetchStatus).toBe('idle');
  });
});
