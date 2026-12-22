import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Message } from '../../src/domain';
import { MessageList, type MessageListProps } from '../../src/pages/chat/MessageList';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const T = 1_700_000_000_000;
const MESSAGES: Message[] = [
  { kind: 'me', at: T, text: '你好' },
  { kind: 'ai', at: T + 1, text: '在呢。', turn_ms: 4200, ttft_ms: 900, turn_id: 'line-7' },
];

const base: MessageListProps = {
  messages: MESSAGES, roleName: '示例乙', roleId: 'si', now: T + 10, frontTitle: null,
  memsOf: () => ({ mems: [], learned: [] }),
  onFront: () => {}, onQueueSide: () => {},
};

const items = () => screen.queryAllByRole('menuitem').map((n) => n.textContent);

describe('chat message menu', () => {
  it('opens the same menu from the keyboard on a focusable bubble and gives focus back when it closes', () => {
    render(<MessageList {...base} onQuote={() => {}} onOpenTrace={() => {}} />);
    const bubble = screen.getByText('在呢。').closest<HTMLElement>('[data-bub][tabindex]')!;
    expect(bubble).toBeTruthy();
    for (const key of [{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }]) {
      bubble.focus();
      fireEvent.keyDown(bubble, key);
      expect(items()).toEqual(['复制', '引用回复', '在诊断中查看此轮']);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(bubble);
    }
  });

  it('a menu stays on its own message when older ones are put in front', () => {
    const write = vi.spyOn(bridge.clipboard, 'writeText');
    const older: Message[] = [{ kind: 'me', at: T - 10, text: '更早的话' }, { kind: 'ai', at: T - 9, text: '更早的回复', turn_ms: 1, turn_id: 'line-6' }];
    const { rerender } = render(<MessageList {...base} />);
    fireEvent.contextMenu(screen.getByText('在呢。'), { clientX: 40, clientY: 50 });
    rerender(<MessageList {...base} messages={[...older, ...MESSAGES]} />);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制' }));
    expect(write).toHaveBeenCalledWith('在呢。');
  });
});
