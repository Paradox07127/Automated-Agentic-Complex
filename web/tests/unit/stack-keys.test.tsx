import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalCard, QuestionBox } from '../../src/features/approval';
import { APPROVALS, NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { stubMatchMedia } from './mediaStub';
import { A1, Q1 } from '../../src/mock/fixtures/ids';

stubMatchMedia();
afterEach(cleanup);

describe('shared approval and question cards', () => {
  it('shows the mouse-only hint on ⏎ for a dangerous card and denies on esc', () => {
    const onDecide = vi.fn();
    render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
    const card = screen.getByLabelText(/^审批：/);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onDecide).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/只能用鼠标点击/);
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(onDecide).toHaveBeenCalledWith('deny');
  });

  it('submits free text without picking an option; with no deadline it writes no time left', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={pick(QUESTIONS, Q1)} now={NOW} compact onAnswer={onAnswer} />);
    expect(screen.queryByText(/不限时/)).toBeNull();
    fireEvent.change(screen.getByLabelText('输入回答'), { target: { value: '单列，但放最后' } });
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
    act(() => void vi.advanceTimersByTime(5000));
    vi.useRealTimers();
    expect(Object.values(onAnswer.mock.calls[0]![0])).toEqual([['单列，但放最后']]);
  });
});
