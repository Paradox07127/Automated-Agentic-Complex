import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TalkFloat } from '../../src/surfaces/desktop/bubble/TalkFloat';
import { saidBar } from '../../src/surfaces/desktop/bubble/useQuickInput';
import type { TalkRow } from '../../src/surfaces/desktop/bubble/useTalkLog';
import { stubMatchMedia } from './mediaStub';

// The talk float under a long reply of hers: 在对话页打开 opens that turn in the main window's 对话; a thought has no turn there.

stubMatchMedia();
afterEach(() => {
  cleanup();
  stubMatchMedia();
});

const LONG = '同步慢的原因找到了，'.repeat(20);

function renderFloat(of: 'line' | 'thought') {
  const onRead = vi.fn();
  const rows: TalkRow[] = [
    { kind: 'you', id: 'you:1', text: '为什么同步这么慢？', at: 0 },
    { kind: 'her', of, bar: saidBar('h-1', LONG), at: 0 },
  ];
  render(
    <TalkFloat name="示例乙" head={null} rows={rows} current="h-1" live={LONG} onOpen={() => {}} onReply={() => {}} vote={null} onStop={null} close={null} speaking={false} notes={null} onRead={onRead} />,
  );
  return onRead;
}

describe('the talk float under a long reply', () => {
  it('offers 在对话页打开 under a long line of hers and opens that turn', () => {
    const onRead = renderFloat('line');
    fireEvent.click(screen.getByRole('button', { name: '在对话页打开' }));
    expect(onRead).toHaveBeenCalledWith('h-1');
  });

  it('offers no 在对话页打开 under a long thought of hers, which still reads wide', () => {
    renderFloat('thought');
    expect(screen.queryByRole('button', { name: '在对话页打开' })).toBeNull();
    expect(document.querySelector('[data-talk]')?.hasAttribute('data-wide')).toBe(true);
  });
});
