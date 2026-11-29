import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { isAgentdTask, type CodingReview } from '../../src/domain';
import { stackScenario } from '../../src/mock/stack';
import { priorityOf, type StackCard } from '../../src/surfaces/stack/model';
import { stubMatchMedia } from './mediaStub';

// Stack card priorities and coding review canonical task id.

stubMatchMedia();
document.documentElement.dataset.surface = 'stack';
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

function cardOf<K extends StackCard['kind']>(scenario: string, pick: (c: StackCard) => boolean): Extract<StackCard, { kind: K }> {
  const c = stackScenario(scenario).cards.find(pick);
  if (!c) throw new Error(`no matching card in ${scenario}`);
  return c as Extract<StackCard, { kind: K }>;
}

describe('coding review task id', () => {
  it('is canonical', () => {
    // @ts-expect-error a coding review carries the canonical task id native pushes (`task:<id>`)
    const bare: CodingReview['task_id'] = 'not-canonical';
    expect(bare).toBe('not-canonical');
    const card = cardOf<'review'>('coding-review', (c) => c.kind === 'review' && c.source === 'coding');
    expect(isAgentdTask(card.item.task_id)).toBe(true);
  });
});

describe('done and brief priorities', () => {
  const variant = (v: string) => cardOf<'notice'>('notices', (c) => c.kind === 'notice' && c.variant === v);

  it('done is P2 and brief is a P3 hint', () => {
    expect(priorityOf(variant('done'))).toBe(2);
    expect(priorityOf(variant('brief'))).toBe(3);
  });
});
