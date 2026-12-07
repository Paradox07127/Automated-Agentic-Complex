// 动作's own tabs: the bar's 桌面预览 belongs to 动作表, a link to a motion row opens 动作表, and a face held on the preview is let
// go when the page goes.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator } from '../../src/pages/character/Operator';

const noop = () => {};

function install() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
  return { facial: vi.spyOn(bridge.avatar.preview, 'facial') };
}

function Op({ motionRow, motionView }: { motionRow?: string; motionView?: 'generate' }) {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <Operator
        roster={[{ id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] }]}
        current="si"
        sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
        offline={false}
        backoff={null}
        onRestart={noop}
        actions={MOTIONS}
        motionsError={null}
        onRetryMotions={noop}
        charState={STATE_WITH_CAUSES}
        toast={noop}
        {...(motionRow ? { motionRow } : {})}
        {...(motionView ? { motionView } : {})}
      />
    </QueryClientProvider>
  );
}

const tab = (name: string) => act(async () => void fireEvent.click(within(screen.getAllByRole('tablist', { name: '角色页签' })[0]!).getByRole('tab', { name: new RegExp(name) })));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('动作 tabs', () => {
  it('shows 桌面预览 on 动作表 only, not over 表情 or 生成', async () => {
    install();
    render(<Op />);
    expect(screen.getByRole('button', { name: /桌面预览/ })).toBeTruthy();
    await tab('表情');
    expect(screen.queryByRole('button', { name: /桌面预览/ })).toBeNull();
    await tab('生成');
    expect(screen.queryByRole('button', { name: /桌面预览/ })).toBeNull();
  });

  it('a link to a motion row opens 动作表 from another tab', async () => {
    install();
    // The table scrolls the linked row into view; jsdom has no scrolling.
    Element.prototype.scrollIntoView = noop;
    const { rerender } = render(<Op />);
    await tab('表情');
    rerender(<Op motionRow="nod" />);
    expect(screen.getByRole('grid', { name: '全部动作' })).toBeTruthy();
  });

  it('a link to 生成 (`?view=generate`) opens that tab, on opening and from another tab', async () => {
    install();
    const { rerender } = render(<Op motionView="generate" />);
    expect(screen.getByRole('region', { name: '生成试播' })).toBeTruthy();
    await tab('表情');
    rerender(<Op />);
    rerender(<Op motionView="generate" />);
    expect(screen.getByRole('region', { name: '生成试播' })).toBeTruthy();
  });

  it('lets a held face go when the page goes', async () => {
    const { facial } = install();
    const { unmount } = render(<Op />);
    await tab('表情');
    const list = await screen.findByRole('list', { name: '表情' });
    await act(async () => void fireEvent.click(within(list).getAllByRole('button')[0]!));
    expect(facial).toHaveBeenLastCalledWith(expect.any(String));
    unmount();
    await waitFor(() => expect(facial).toHaveBeenLastCalledWith(null));
  });
});
