import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../src/domain';
import type { TextMessageProps } from '../../src/pages/chat/TextMessage';

const renders = new Map<string, number>();

vi.mock('../../src/pages/chat/TextMessage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pages/chat/TextMessage')>();
  return {
    ...actual,
    TextMessage: (props: TextMessageProps) => {
      const id = props.turnId ?? `${props.mine ? 'me' : 'ai'}:${props.at}`;
      renders.set(id, (renders.get(id) ?? 0) + 1);
      return actual.TextMessage(props);
    },
  };
});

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

describe('MessageList memoization on long threads', () => {
  beforeEach(() => {
    renders.clear();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });

  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
  });

  it('skips re-rendering historical rows while the tail message streams with fresh parent closures and timestamps', () => {
    const { rerender } = render(<MessageList {...makeProps(makeThread(30, 'delta 0'), T + 90_000)} />);
    expect(renders.get('turn-0')).toBe(1);
    expect(renders.get(`me:${T}`)).toBe(1);
    expect(renders.get('turn-29')).toBe(1);

    for (let step = 1; step <= 5; step += 1) {
      rerender(<MessageList {...makeProps(makeThread(30, `delta ${step}`), T + 90_000 + step * 50)} />);
    }

    for (let i = 0; i < 29; i += 1) {
      expect(renders.get(`me:${T + i * 2000}`), `me ${i}`).toBe(1);
      expect(renders.get(`turn-${i}`), `ai ${i}`).toBe(1);
    }
    expect(renders.get(`me:${T + 29 * 2000}`)).toBe(1);
    expect(renders.get('turn-29')).toBe(6);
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
    expect(renders.get('turn-0')).toBe(1);

    fireEvent.contextMenu(screen.getByText('reply 0'), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole('menuitem', { name: '引用回复' }));
    expect(firstQuote).not.toHaveBeenCalled();
    expect(latestQuote).toHaveBeenCalledWith('reply 0', { kind: 'ai', at: T + 1000, turn_id: 'turn-0' });

    fireEvent.contextMenu(screen.getByText('reply 0'), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole('menuitem', { name: '在诊断中查看此轮' }));
    expect(firstTrace).not.toHaveBeenCalled();
    expect(latestTrace).toHaveBeenCalledWith('turn-0');
  });

  it('re-renders only the single historical row whose memory tags change', () => {
    const { rerender } = render(<MessageList {...makeProps(makeThread(10, 'tail'), T + 30_000)} />);
    expect(renders.get('turn-3')).toBe(1);
    expect(renders.get('turn-4')).toBe(1);

    rerender(
      <MessageList
        {...makeProps(makeThread(10, 'tail'), T + 30_500, {
          memsOf: (id) => (id === 'turn-3' ? { mems: [], learned: [{ id: 'f1', text: 'prefers short replies' }] } : { mems: [], learned: [] }),
        })}
      />,
    );

    expect(renders.get('turn-3')).toBe(2);
    expect(renders.get('turn-4')).toBe(1);
  });
});
