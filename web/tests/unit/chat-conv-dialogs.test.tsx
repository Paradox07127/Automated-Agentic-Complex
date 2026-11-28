import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../../src/domain';
import { DeleteCard } from '../../src/pages/chat/ConvDialogs';

afterEach(cleanup);

const conv = { id: 'c1', title: '周报', turn_count: 3, archived: false } as Conversation;

describe('chat 删除对话 card', () => {
  const draw = () => {
    const onClose = vi.fn();
    render(<DeleteCard conv={conv} onClose={onClose} onArchive={vi.fn()} onDelete={vi.fn()} />);
    const scrim = screen.getByRole('dialog').parentElement!;
    return { onClose, scrim };
  };

  it('closes on a press on the scrim, as the other dialogs do', () => {
    const { onClose, scrim } = draw();
    fireEvent.mouseDown(scrim);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when a press inside the card is released on the scrim', () => {
    const { onClose, scrim } = draw();
    fireEvent.mouseDown(screen.getByRole('button', { name: '取消' }));
    // The browser sends the click to the common ancestor of press and release: the scrim.
    fireEvent.click(scrim);
    expect(onClose).not.toHaveBeenCalled();
  });
});
