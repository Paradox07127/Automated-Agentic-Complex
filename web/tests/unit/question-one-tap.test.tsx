// Her question on the chat stream and the task paper: a tap on an option answers it, held 5 s with 撤销 before it is sent.
import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionBox } from '../../src/features/approval';
import { NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { Q1 } from '../../src/mock/fixtures/ids';
import { QuestionCard } from '../../src/pages/chat/QuestionCard';
import { QuestionPaper } from '../../src/pages/tasks/Papers';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const q1 = pick(QUESTIONS, Q1);

describe('the question card says only what it waits for', () => {
  it('has no 角色, no 不限时 and no 待回答 tag while it waits', () => {
    const { container } = render(<QuestionBox question={q1} now={NOW} onAnswer={() => {}} onCancel={() => {}} />);
    expect(container.textContent).not.toMatch(/角色|不限时|待回答/);
    expect(container.querySelector('[data-stub="StatusTag"]')).toBeNull();
    expect(screen.getByText(/等了/)).toBeTruthy();
  });

  it('writes 剩余 N 秒 when the question has a deadline', () => {
    render(<QuestionBox question={{ ...q1, seconds_left: 41 }} now={NOW} onAnswer={() => {}} />);
    expect(screen.getByRole('timer').textContent).toBe('剩余 41 秒');
  });

  it('the chat card drops them too and keeps 提问 and 后台任务的请求', () => {
    const { container } = render(<QuestionCard at={q1.since} question={q1} request={{ ...q1, job_id: 'job-1' }} roleName="示例甲" now={NOW} answered={null} onAnswer={() => {}} onCancel={() => {}} />);
    expect(container.textContent).not.toMatch(/角色|不限时|待回答/);
    expect(screen.getByText('提问')).toBeTruthy();
    expect(screen.getByText('后台任务的请求')).toBeTruthy();
  });
});

describe('a tap on an option answers', () => {
  it('holds the answer 5 s with 撤销, then sends it once', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} onCancel={() => {}} />);
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    expect(screen.getByText('已回答：包含')).toBeTruthy();
    expect(screen.getByText('5 秒内可撤销')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '撤销' }));
    expect(screen.queryByRole('option')).toBeNull();
    flush(() => void vi.advanceTimersByTime(4900));
    expect(onAnswer).not.toHaveBeenCalled();
    flush(() => void vi.advanceTimersByTime(200));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'] });
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });

  it('撤销 goes back to the unanswered card and sends nothing', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole('option', { name: '不包含' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getAllByRole('option').every((o) => o.getAttribute('aria-selected') === 'false')).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('option', { name: '不包含' }));
    flush(() => void vi.advanceTimersByTime(10_000));
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('sends at once when the card goes away inside the 5 s', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    const { unmount } = render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    unmount();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    flush(() => void vi.advanceTimersByTime(10_000));
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('sends at once when the page is left inside the 5 s', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    window.dispatchEvent(new Event('pagehide'));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    flush(() => void vi.advanceTimersByTime(10_000));
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('while the answer is on its way the card takes no second answer', async () => {
    vi.useFakeTimers();
    let done = () => {};
    const onAnswer = vi.fn(() => new Promise<void>((r) => (done = r)));
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    flush(() => void vi.advanceTimersByTime(5000));
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByText('已回答：包含')).toBeTruthy();
    // It did not go through (the page kept the card): the options come back.
    await flush(async () => done());
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('free text still goes with ⏎; 提交回答 shows only while there is text', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    const box = screen.getByLabelText('写下回答');
    fireEvent.change(box, { target: { value: '单列，但放最后' } });
    expect(screen.getByRole('button', { name: '提交回答' })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByText('已回答：单列，但放最后')).toBeTruthy();
    flush(() => void vi.advanceTimersByTime(5000));
    expect(Object.values(onAnswer.mock.calls[0]![0])).toEqual([['单列，但放最后']]);
  });

  it('arrow keys and digits move between the options; ⏎ on one answers with it', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    const list = screen.getByRole('listbox');
    const [a, b, c] = within(list).getAllByRole('option');
    a!.focus();
    fireEvent.keyDown(a!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(b);
    fireEvent.keyDown(b!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(a);
    fireEvent.keyDown(a!, { key: '3' });
    expect(document.activeElement).toBe(c);
    expect(onAnswer).not.toHaveBeenCalled();
    // A focused button activates on ⏎ as a click.
    fireEvent.click(c!);
    flush(() => void vi.advanceTimersByTime(5000));
    expect(Object.values(onAnswer.mock.calls[0]![0])).toEqual([['单列一节']]);
  });

  it('the compact daily-brief card answers on a tap too, held 5 s with 撤销', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} compact onAnswer={onAnswer} />);
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    expect(screen.getByText('已回答：包含')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '撤销' }));
    flush(() => void vi.advanceTimersByTime(4900));
    expect(onAnswer).not.toHaveBeenCalled();
    flush(() => void vi.advanceTimersByTime(200));
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'] });
  });

  it('the compact card: 撤销 sends nothing; leaving the page or the card going away sends at once', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionBox question={q1} now={NOW} compact onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '不包含' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getAllByRole('option')).toHaveLength(3);
    flush(() => void vi.advanceTimersByTime(10_000));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    window.dispatchEvent(new Event('pagehide'));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    cleanup();
    const { unmount } = render(<QuestionBox question={q1} now={NOW} compact onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    unmount();
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it('a compact card with two questions still picks first and sends with 提交回答', () => {
    const onAnswer = vi.fn();
    const two = { ...q1, questions: [q1.questions[0]!, { ...q1.questions[0]!, id: 'q-two', question: '放在哪一节？' }] };
    render(<QuestionBox question={two} now={NOW} compact onAnswer={onAnswer} />);
    const [first, second] = screen.getAllByRole('listbox');
    fireEvent.click(within(first!).getByRole('option', { name: '包含' }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(within(second!).getByRole('option', { name: '不包含' }));
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'], 'q-two': ['不包含'] });
  });

  it('the task paper answers the same way', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    render(<QuestionPaper question={q1} now={NOW} onAnswer={onAnswer} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy();
    flush(() => void vi.advanceTimersByTime(5000));
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});
