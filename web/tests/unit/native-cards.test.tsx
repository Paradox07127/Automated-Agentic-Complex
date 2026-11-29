import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stackScenario } from '../../src/mock/stack';
import { orderCards, priorityOf, visibleCards, type DesktopStackCard } from '../../src/surfaces/stack/model';
import { stubMatchMedia } from './mediaStub';

// The notices native raises itself (电脑操作, 语音提示, 角色加载) and the 屏幕识读 receipt.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function card<V extends DesktopStackCard['variant']>(scenario: string, variant: V): Extract<DesktopStackCard, { variant: V }> {
  const c = stackScenario(scenario).cards.find((x) => x.kind === 'notice' && x.variant === variant);
  if (!c) throw new Error(`no ${variant} in ${scenario}`);
  return c as Extract<DesktopStackCard, { variant: V }>;
}

describe('priority and order', () => {
  it('puts 电脑操作 (P0) above every pending card, 角色加载 at P2 and 语音提示 at P3', () => {
    const computer = card('desktop', 'computer');
    expect(priorityOf(computer)).toBe(0);
    expect(priorityOf(card('desktop-progress', 'loading'))).toBe(2);
    expect(priorityOf(card('desktop', 'voice'))).toBe(3);
    const ordered = orderCards(stackScenario('desktop').cards);
    expect(ordered.map((c) => c.id)).toEqual(['computer-use', expect.any(String), 'voice-hint']);
    expect(ordered[1]?.kind).toBe('approval');
    // The resident P0 stays on screen even with more than three open cards.
    const many = orderCards([...stackScenario('default').cards, computer]);
    expect(visibleCards(many, false)[0]?.id).toBe('computer-use');
  });

  it('orders the other notices by priority, newest first', () => {
    const ordered = orderCards(stackScenario('desktop-progress').cards);
    expect(ordered.map((c) => c.kind === 'notice' && c.variant)).toEqual(['loading', 'voice', 'look']);
  });
});
