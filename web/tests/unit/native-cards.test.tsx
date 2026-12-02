import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stackScenario } from '../../src/mock/stack';
import { priorityOf, type DesktopStackCard } from '../../src/surfaces/stack/model';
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

describe('priority', () => {
  it('puts 电脑操作 at P0, 角色加载 at P2 and 语音提示 at P3', () => {
    expect(priorityOf(card('desktop', 'computer'))).toBe(0);
    expect(priorityOf(card('desktop-progress', 'loading'))).toBe(2);
    expect(priorityOf(card('desktop', 'voice'))).toBe(3);
  });
});
