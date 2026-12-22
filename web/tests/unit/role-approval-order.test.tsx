import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { settleCard } from '../../src/bridge/stackCards';
import { fromInteraction, sortPending, type StackCard } from '../../src/domain';
import { approvalView, isApprovalCard } from '../../src/features/approval';
import i18n from '../../src/i18n';
import { NOW, WIRE_INTERACTION_APPROVAL, WIRE_INTERACTION_APPROVAL_DANGER } from '../../src/mock/fixtures';
import type { CardAction } from '../../src/domain/stack';
import { useStackActions } from '../../src/surfaces/stack/useStackActions';

vi.mock('../../src/bridge/stackCards', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/bridge/stackCards')>();
  return { ...real, settleCard: vi.fn(real.settleCard) };
});

// A role approval ranks and answers like a broker approval.

document.documentElement.dataset.surface = 'stack';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Question = Extract<StackCard, { kind: 'question' }>;

const role = (w: typeof WIRE_INTERACTION_APPROVAL, extra: Partial<Question> = {}): Question => ({ id: w.request_id, kind: 'question', at: NOW, item: fromInteraction(w, NOW), ...extra });

const danger = role(WIRE_INTERACTION_APPROVAL_DANGER);

function hook(card: StackCard) {
  const toast = vi.fn();
  const { result } = renderHook(() => useStackActions({ toast }, () => card));
  return { toast, result };
}

describe(' answering a role approval', () => {
  const allow = (c: StackCard) => {
    if (!isApprovalCard(c)) throw new Error(`${c.id} is not an approval`);
    return approvalView(c).action('allow')!;
  };

  it('a dangerous allow from the card\'s second click is answered at agentd', async () => {
    const request = vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 200, body: { ok: true } });
    const { result } = hook(danger);
    const action = { ...allow(danger), confirmed: true } as Extract<CardAction, { type: 'answer' }>;
    result.current.act(action);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(request.mock.calls[0]?.slice(0, 3)).toEqual(['POST', `/agent/interactions/${danger.id}/answer`, { expected_version: action.expected_version, answers: action.answers }]);
  });

  it('settles the card with a receipt in the display language', async () => {
    await i18n.changeLanguage('en');
    try {
      vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 200, body: { ok: true } });
      const { result } = hook(danger);
      result.current.act({ ...allow(danger), confirmed: true } as CardAction);
      await waitFor(() => expect(settleCard).toHaveBeenCalledWith(danger.id, 'Approved', 'approved'));
      result.current.act({ type: 'decide', id: 'broker-1', decision: 'allow_session', generation: 1 });
      await waitFor(() => expect(settleCard).toHaveBeenCalledWith('broker-1', 'Approved (same kind in this session)', 'approved'));
      // Cancelled, the approval still reads as refused though approvalView knows only the zh-Hans receipt words.
      result.current.act({ type: 'cancel-question', id: danger.id, expected_version: 1 });
      await waitFor(() => expect(settleCard).toHaveBeenCalledWith(danger.id, 'Request cancelled', 'denied'));
    } finally {
      await i18n.changeLanguage('zh-Hans');
    }
  });
});

describe('an exact-call approval is an approval outside the stack too', () => {
  it('sortPending puts an exact call about to expire before a dangerous broker approval', () => {
    const exact = { id: 'exact', kind: 'question' as const, interaction_kind: 'approval' as const, seconds_left: 8, since: 2 };
    const brokerDanger = { id: 'broker', kind: 'approval' as const, dangerous: true, seconds_left: 40, since: 1 };
    expect(sortPending([brokerDanger, exact]).map((x) => x.id)).toEqual(['exact', 'broker']);
  });
});
