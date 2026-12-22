import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TalkFloat } from '../../src/surfaces/desktop/bubble/TalkFloat';
import { saidBar, useQuickInput } from '../../src/surfaces/desktop/bubble/useQuickInput';
import { useTalkLog, type TalkRow } from '../../src/surfaces/desktop/bubble/useTalkLog';
import { messageBlocks } from '../../src/features/message';
import { stubMatchMedia } from './mediaStub';

// messageBlocks as a spy, so a case can count how often a line is read.
vi.mock('../../src/features/message', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/features/message')>();
  return { ...real, messageBlocks: vi.fn(real.messageBlocks) };
});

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

  it('offers no 在对话页打开 under a long thought of hers', () => {
    renderFloat('thought');
    expect(screen.queryByRole('button', { name: '在对话页打开' })).toBeNull();
  });
});

describe('the talk float while her line streams', () => {
  it('does not read her past lines again for each new piece of the current one', () => {
    const past = '同步已经好了。';
    const props = { name: '示例乙', head: null, current: 'h-2', onOpen: () => {}, onReply: () => {}, vote: null, onStop: null, close: null, speaking: false, notes: null, onRead: () => {} };
    const rowsOf = (text: string): TalkRow[] => [
      { kind: 'her', of: 'line', bar: saidBar('h-1', past), at: 0 },
      { kind: 'her', of: 'line', bar: { ...saidBar('h-2', text), phase: 'streaming' }, at: 0 },
    ];
    const { rerender } = render(<TalkFloat {...props} rows={rowsOf('还')} live="还" />);
    const read = () => vi.mocked(messageBlocks).mock.calls.filter(([text]) => text === past).length;
    const before = read();
    expect(before).toBeGreaterThan(0);
    rerender(<TalkFloat {...props} rows={rowsOf('还有')} live="还有" />);
    expect(read()).toBe(before);
  });
});

describe('the user line sent while her answer is already accepted', () => {
  const thinking = { ...saidBar('h-2', ''), phase: 'thinking' as const };

  it('goes above that answer in the 通讯窗 log', () => {
    const { result } = renderHook(() => useQuickInput([{ kind: 'her', of: 'line', bar: saidBar('h-1', '在！') }]));
    act(() => result.current.hear(thinking));
    act(() => result.current.said('用两句话说说你今天的心情。'));
    expect(result.current.log.map((e) => (e.kind === 'you' ? e.text : e.bar.id))).toEqual(['h-1', '用两句话说说你今天的心情。', 'h-2']);
  });

  it('goes above that answer in the talk float', () => {
    const { result } = renderHook(() => useTalkLog());
    act(() => void result.current.hear([{ of: 'line', bar: saidBar('h-1', '在！') }, { of: 'line', bar: thinking }]));
    act(() => result.current.said('用两句话说说你今天的心情。'));
    expect(result.current.hear([]).map((r) => (r.kind === 'you' ? r.text : r.bar.id))).toEqual(['h-1', '用两句话说说你今天的心情。', 'h-2']);
  });
});
