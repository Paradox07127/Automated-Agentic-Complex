import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { fromInteraction, sortPending, type StackCard } from '../../src/domain';
import { statusLabel } from '../../src/features/task/labels';
import { approvalView, isApprovalCard } from '../../src/features/approval';
import { NOW, WIRE_INTERACTION_APPROVAL, WIRE_INTERACTION_APPROVAL_DANGER } from '../../src/mock/fixtures';
import type { CardAction } from '../../src/surfaces/stack/actions';
import { priorityOf } from '../../src/surfaces/stack/model';
import { useStackActions } from '../../src/surfaces/stack/useStackActions';

// A role approval ranks and answers like a broker approval.

document.documentElement.dataset.surface = 'stack';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Question = Extract<StackCard, { kind: 'question' }>;

const role = (w: typeof WIRE_INTERACTION_APPROVAL, extra: Partial<Question> = {}): Question => ({ id: w.request_id, kind: 'question', at: NOW, item: fromInteraction(w, NOW), ...extra });

const danger = role(WIRE_INTERACTION_APPROVAL_DANGER);
const plain = role(WIRE_INTERACTION_APPROVAL);
const stale = () => Object.assign(new Error('approval_expired'), { code: 'stale' });

function hook(card: StackCard) {
  const toast = vi.fn();
  const { result } = renderHook(() => useStackActions({ toast }, () => card));
  return { toast, result };
}

describe(' priority', () => {
  it('a dangerous role approval is P0 and a plain one P1', () => {
    expect(priorityOf(danger)).toBe(0);
    expect(priorityOf(plain)).toBe(1);
  });
});

describe(' answering a role approval', () => {
  const allow = (c: StackCard) => {
    if (!isApprovalCard(c)) throw new Error(`${c.id} is not an approval`);
    return approvalView(c).action('allow')!;
  };

  it('a dangerous allow from the card\'s second click carries { confirmed: true }', async () => {
    const decide = vi.spyOn(getBridge().stack, 'decide').mockResolvedValue(undefined);
    const { result } = hook(danger);
    result.current.act({ ...allow(danger), confirmed: true } as CardAction);
    await waitFor(() => expect(decide).toHaveBeenCalled());
    expect(decide.mock.calls[0]?.[2]).toEqual({ confirmed: true });
  });

  it('a plain allow needs no confirmation', async () => {
    const decide = vi.spyOn(getBridge().stack, 'decide').mockResolvedValue(undefined);
    const { result } = hook(plain);
    result.current.act(allow(plain));
    await waitFor(() => expect(decide).toHaveBeenCalled());
    expect(decide.mock.calls[0]).toHaveLength(2);
  });

  it('a card settled elsewhere (stale) raises no toast', async () => {
    const decide = vi.spyOn(getBridge().stack, 'decide').mockRejectedValue(stale());
    const { toast, result } = hook(plain);
    result.current.act(allow(plain));
    await waitFor(() => expect(decide).toHaveBeenCalled());
    await Promise.resolve();
    await Promise.resolve();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('an exact-call approval is an approval outside the stack too', () => {
  it('sortPending puts an exact call about to expire before a dangerous broker approval', () => {
    const exact = { id: 'exact', kind: 'question' as const, interaction_kind: 'approval' as const, seconds_left: 8, since: 2 };
    const brokerDanger = { id: 'broker', kind: 'approval' as const, dangerous: true, seconds_left: 40, since: 1 };
    expect(sortPending([brokerDanger, exact]).map((x) => x.id)).toEqual(['exact', 'broker']);
  });

  it('statusLabel counts it as an approval', () => {
    const item = fromInteraction(WIRE_INTERACTION_APPROVAL, NOW);
    expect(item.kind).toBe('question');
    expect(statusLabel({ status: 'running' }, 'waiting', [item])).toBe('待批准 │ 1 张');
  });
});
