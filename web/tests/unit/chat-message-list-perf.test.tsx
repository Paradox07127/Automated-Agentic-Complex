import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../src/domain';
import { createFakeBridge } from '../../src/bridge/fake';
import { MessageList, type MessageListProps } from '../../src/pages/chat/MessageList';

const T = 1_700_000_000_000;

function makeThread(pairs: number, tailText: string): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < pairs; i += 1) {
    out.push({ kind: 'me', at: T + i * 2000, text: `line ${i}` });
    out.push({
      kind: 'ai',
      at: T + i * 2000 + 1000,
      text: i === pairs - 1 ? tailText : `reply ${i}`,
      turn_ms: 500,
      ttft_ms: 100,
      turn_id: `turn-${i}`,
    });
  }
  return out;
}

function makeProps(messages: Message[], now: number, overrides: Partial<MessageListProps> = {}): MessageListProps {
  return {
    messages,
    roleName: 'TestRole',
    roleId: 'role-a',
    now,
    frontTitle: null,
    memsOf: () => ({ mems: [], learned: [] }),
    failureOf: () => null,
    onFront: () => {},
    onQueueSide: () => {},
    onQuote: () => {},
    onOpenTrace: () => {},
    ...overrides,
  };
}

describe('streaming conversation history', () => {
  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });

  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
  });

  it('invokes the latest callbacks on memoized historical rows after parent rerenders', () => {
    const firstQuote = vi.fn();
    const latestQuote = vi.fn();
    const firstTrace = vi.fn();
    const latestTrace = vi.fn();
    const { rerender } = render(
      <MessageList {...makeProps(makeThread(4, 'tail 0'), T + 20_000, { onQuote: firstQuote, onOpenTrace: firstTrace })} />,
    );
    rerender(
      <MessageList {...makeProps(makeThread(4, 'tail 1'), T + 20_100, { onQuote: latestQuote, onOpenTrace: latestTrace })} />,
    );
    expect(screen.getByText('tail 1')).toBeTruthy();

    fireEvent.contextMenu(screen.getByText('reply 0'), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole('menuitem', { name: '引用回复' }));
    expect(firstQuote).not.toHaveBeenCalled();
    expect(latestQuote).toHaveBeenCalledWith('reply 0', { kind: 'ai', at: T + 1000, turn_id: 'turn-0' });

    fireEvent.contextMenu(screen.getByText('reply 0'), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole('menuitem', { name: '在诊断中查看此轮' }));
    expect(firstTrace).not.toHaveBeenCalled();
    expect(latestTrace).toHaveBeenCalledWith('turn-0');
  });
});
