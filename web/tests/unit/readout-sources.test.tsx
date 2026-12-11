import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { QuestionCard } from '../../src/pages/chat/QuestionCard';
import { Q1 } from '../../src/mock/fixtures/ids';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('cancelling a chat question waits 5 s with 撤销', () => {
  const q1 = pick(QUESTIONS, Q1);
  const card = (onCancel: () => void) => <QuestionCard at={q1.since} question={q1} roleName="示例甲" now={NOW} answered={null} onAnswer={() => {}} onCancel={onCancel} />;

  it('undo keeps the question; letting 5 s pass cancels it', () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    render(card(onCancel));
    fireEvent.click(screen.getByRole('button', { name: '取消请求' }));
    expect(screen.getByText(/已取消这次提问/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('button', { name: '取消请求' })).toBeTruthy();
    flush(() => void vi.advanceTimersByTime(6000));
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消请求' }));
    flush(() => void vi.advanceTimersByTime(4600));
    expect(onCancel).not.toHaveBeenCalled();
    flush(() => void vi.advanceTimersByTime(600));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a cancelled question reads 已取消这次提问, not 已回答', () => {
    render(<QuestionCard at={q1.since} question={null} roleName="示例甲" now={NOW} answered={null} cancelled onAnswer={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole('status').textContent).toBe('已取消这次提问');
    expect(screen.queryByText(/已回答/)).toBeNull();
  });
});
