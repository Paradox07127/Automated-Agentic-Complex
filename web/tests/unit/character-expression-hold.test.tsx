// 角色页 动作 →「表情」: a hold the preview refuses leaves the row as it was before the click, and says why.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { ExpressionList } from '../../src/pages/character/ExpressionList';

let bridge: AgenticComplexBridge;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  toast.mockReset();
});

function Expressions() {
  const [playing, setPlaying] = useState<string | null>(null);
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <ExpressionList character="si" playing={playing} onPlaying={setPlaying} toast={toast} />
    </QueryClientProvider>
  );
}

const row = (name: string) => within(screen.getByRole('list', { name: '表情' })).getByRole('button', { name });

describe('表情 hold refused', () => {
  it('a refused hold leaves the row unlit and toasts the failure', async () => {
    vi.spyOn(bridge.avatar.preview, 'facial').mockRejectedValue({ code: 'not_implemented' });
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    expect(row('害羞').getAttribute('aria-pressed')).toBe('false');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]![1]).toEqual({ severity: 'danger' });
  });

  it('a refused release keeps the held row lit', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial');
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    facial.mockRejectedValue({ code: 'failed' });
    await click(row('害羞'));
    expect(row('害羞').getAttribute('aria-pressed')).toBe('true');
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
