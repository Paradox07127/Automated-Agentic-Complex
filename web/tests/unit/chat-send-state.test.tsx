import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSendState } from '../../src/pages/chat/useSendState';

const q = new URLSearchParams();

describe('「发送中」 belongs to the topic the line was sent in', () => {
  it('a send in topic A leaves topic B free, and A still shows it on return', () => {
    const { result, rerender } = renderHook(({ conv }) => useSendState(q, null, conv, null, [], []), { initialProps: { conv: 'A' } });
    act(() => result.current.setSending('A', true));
    expect(result.current.sending).toBeTruthy();
    rerender({ conv: 'B' });
    expect(result.current.sending).toBeFalsy();
    rerender({ conv: 'A' });
    expect(result.current.sending).toBeTruthy();
    act(() => result.current.setSending('A', false));
    expect(result.current.sending).toBeFalsy();
  });
});
