import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { ApprovalCard, CONFIRM_MS } from '../../src/features/approval/ApprovalCard';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';
import { stackScenario } from '../../src/mock/stack';
import type { StackCard } from '../../src/surfaces/stack/model';
import { useStackActions } from '../../src/surfaces/stack/useStackActions';
import { stubMatchMedia } from './mediaStub';

// A dangerous approve takes two clicks within CONFIRM_MS on every approval card; on the desktop the decision goes to
// agentd, which has the shell ask natively where it must.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const approveButton = () => screen.getByRole('button', { name: /批准/ });

describe('ApprovalCard: 确认批准', () => {
  it('falls back to 批准 after the window, so a late click starts over', () => {
    vi.useFakeTimers();
    const onDecide = vi.fn();
    render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
    fireEvent.click(approveButton());
    act(() => void vi.advanceTimersByTime(CONFIRM_MS + 1));
    expect(approveButton().textContent).not.toContain('确认');
    fireEvent.click(approveButton());
    expect(onDecide).not.toHaveBeenCalled();
    expect(approveButton().textContent).toContain('确认批准');
  });

  it('a double click stays at 确认批准: its second click does not confirm', () => {
    vi.useFakeTimers();
    const onDecide = vi.fn();
    render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
    fireEvent.click(approveButton());
    act(() => void vi.advanceTimersByTime(100));
    fireEvent.click(approveButton());
    expect(onDecide).not.toHaveBeenCalled();
    expect(approveButton().textContent).toContain('确认批准');
  });

  it('stays 确认批准 for as many seconds as its countdown first shows', () => {
    vi.useFakeTimers();
    render(<ApprovalCard approval={pick(APPROVALS, A1)} />);
    fireEvent.click(approveButton());
    const shown = Number(/（(\d+) 秒）/.exec(approveButton().textContent!)![1]);
    act(() => void vi.advanceTimersByTime(shown * 1000 - 1));
    expect(approveButton().textContent).toContain('确认批准');
  });

  it('Enter on the focused dangerous 批准 gives one mouse-only hint', () => {
    render(<ApprovalCard approval={pick(APPROVALS, A1)} />);
    fireEvent.keyDown(approveButton(), { key: 'Enter' });
    expect([...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status')]).toHaveLength(1);
  });
});

describe('useStackActions: an approval decides at agentd', () => {
  const danger = stackScenario('default').cards.find((c): c is Extract<StackCard, { kind: 'approval' }> => c.kind === 'approval' && c.item.dangerous);

  it('posts the verdict and generation whether or not the card\'s second click confirmed it', async () => {
    if (!danger) throw new Error('the default scenario has a dangerous approval');
    const request = vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 200, body: { ok: true } });
    const { result } = renderHook(() => useStackActions({ toast: () => {} }, () => danger));
    await act(async () => result.current.act({ type: 'decide', id: danger.id, decision: 'allow', generation: danger.item.generation, confirmed: true }));
    await act(async () => result.current.act({ type: 'decide', id: danger.id, decision: 'deny', generation: danger.item.generation }));
    const body = (decision: string) => ['POST', `/approvals/${danger.id}/decision`, { decision, generation: danger.item.generation }, undefined];
    expect(request.mock.calls).toEqual([body('allow'), body('deny')]);
  });
});

describe('useStackActions: a decision that did not go out', () => {
  const card = stackScenario('default').cards.find((c): c is Extract<StackCard, { kind: 'approval' }> => c.kind === 'approval')!;
  const failure = (code: string) => Object.assign(new Error(`${code}: x`), { code });

  it.each([['busy', failure('busy')], ['a transport error', new TypeError('fetch failed')]])(
    '%s raises a danger toast',
    async (_name, e) => {
      vi.spyOn(getBridge().agentd, 'request').mockRejectedValue(e);
      const toast = vi.fn();
      const { result } = renderHook(() => useStackActions({ toast }, () => card));
      await act(async () => result.current.act({ type: 'decide', id: card.id, decision: 'allow', generation: card.item.generation }));
      expect(toast).toHaveBeenCalledTimes(1);
      expect(toast.mock.calls[0]![0].tone).toBe('danger');
    },
  );
});
