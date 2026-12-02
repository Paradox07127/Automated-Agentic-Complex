import { act as flush, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { StackCard as DomainStackCard } from '../../src/domain';
import { stackScenario } from '../../src/mock/stack';
import type { StackCard } from '../../src/surfaces/stack/model';
import { useStackActions } from '../../src/surfaces/stack/useStackActions';
import { stubMatchMedia } from './mediaStub';

// Reminder replies on the stack surface.

stubMatchMedia();
// The stack page runs on the stack surface; getBridge() builds its fake for the surface named here.
document.documentElement.dataset.surface = 'stack';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = '';
});

function cardOf(scenario: string, pick: (c: StackCard) => boolean): StackCard {
  const c = stackScenario(scenario).cards.find(pick);
  if (!c) throw new Error(`no matching card in ${scenario}`);
  return c;
}

const reminder = cardOf('delivery', (c) => c.kind === 'notice' && c.variant === 'reminder') as Extract<DomainStackCard, { kind: 'notice' }>;
const commitment = reminder.commitment_id!;

function reminderHook() {
  const toast = vi.fn();
  const { result } = renderHook(() => useStackActions({ toast }, () => reminder));
  const texts = () => toast.mock.calls.map((c) => (c[0] as { text: string }).text);
  return { act: result.current.act, toast, texts };
}

describe('reminder replies from agentd', () => {
  it('a 503 完成 says so in Chinese, without the English code', async () => {
    vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 503, body: null, error: { code: 'no_commitments' } });
    const h = reminderHook();
    await flush(async () => h.act({ type: 'complete', id: reminder.id, commitment }));
    expect(h.texts()).toHaveLength(1);
    expect(h.texts()[0]).toMatch(/^没能完成提醒/);
    expect(h.texts()[0]).not.toMatch(/[a-z_]{3,}/);
  });

  it('a request the bridge refused is a failure, not a 完成', async () => {
    vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 0, body: null, error: { code: 'surface_not_allowed' } });
    const h = reminderHook();
    await flush(async () => h.act({ type: 'complete', id: reminder.id, commitment }));
    expect(h.toast.mock.calls.map((c) => (c[0] as { tone?: string }).tone)).toEqual(['danger']);
  });

  it('延后 waits for agentd: a failure keeps the card and says so in Chinese', async () => {
    vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 503, body: null, error: { code: 'no_commitments' } });
    const h = reminderHook();
    await flush(async () => h.act({ type: 'snooze', id: reminder.id, commitment, minutes: 15 }));
    expect(h.texts()).toHaveLength(1);
    expect(h.texts()[0]).toMatch(/^没能延后提醒/);
    expect(h.texts()[0]).not.toMatch(/[a-z_]{3,}/);
  });
});
