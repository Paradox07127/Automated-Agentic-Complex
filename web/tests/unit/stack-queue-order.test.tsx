import { describe, expect, it } from 'vitest';
import { stackScenario } from '../../src/mock/stack';
import { orderCards, type StackCard } from '../../src/surfaces/stack/model';
import { A2, Q1 } from '../../src/mock/fixtures/ids';

// The stack theme tests moved to stack-compact-cards.test.tsx with the shell's useSystemTheme.

describe('stack pending order', () => {
  it('puts kind after time left and before waiting time', () => {
    const cards = stackScenario('default').cards.flatMap((c): StackCard[] => {
      if (c.id === A2 && c.kind === 'approval') return [{ ...c, item: { ...c.item, dangerous: false, seconds_left: 100, since: 2 } }];
      if (c.id === Q1 && c.kind === 'question') return [{ ...c, item: { ...c.item, seconds_left: 100, since: 1 } }];
      return [];
    });
    expect(orderCards(cards).map((c) => c.id)).toEqual([A2, Q1]);
  });
});
