// Her question on the chat stream and the task paper: a tap on an option answers it, held 5 s with 撤销 before it is sent.
import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionBox } from '../../src/features/approval';
import { NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { Q1 } from '../../src/mock/fixtures/ids';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const q1 = pick(QUESTIONS, Q1);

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
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'] }, false);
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

  it('sends a held answer once on pagehide or card removal and leaves focus on the new page', async () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    const { unmount } = render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('option', { name: '包含' }));
    await flush(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'] }, false);

    // Navigating inside the app can remove just the card, without a pagehide event.
    fireEvent.click(screen.getByRole('option', { name: '不包含' }));
    render(<input aria-label="新页面" />);
    const next = screen.getByRole('textbox', { name: '新页面' });
    next.focus();
    unmount();
    expect(onAnswer).toHaveBeenLastCalledWith({ [q1.questions[0]!.id]: ['不包含'] }, true);
    await flush(async () => { vi.advanceTimersByTime(10_000); });
    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(next);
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

  it('a send that comes back unanswered leaves focus where the user moved it, and the card answerable', async () => {
    vi.useFakeTimers();
    let done = () => {};
    const onAnswer = vi.fn(() => new Promise<void>((r) => (done = r)));
    const elsewhere = document.body.appendChild(document.createElement('input'));
    try {
      render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
      fireEvent.click(screen.getByRole('option', { name: '包含' }));
      flush(() => void vi.advanceTimersByTime(5000));
      elsewhere.focus();
      await flush(async () => done());
      expect(document.activeElement).toBe(elsewhere);
      fireEvent.click(screen.getByRole('option', { name: '不包含' }));
      expect(screen.getByText('已回答：不包含')).toBeTruthy();
    } finally {
      elsewhere.remove();
    }
  });

  it('a compact card with two questions picks first; 提交回答 holds the answers 5 s with 撤销 as the full card does', () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn();
    const two = { ...q1, questions: [q1.questions[0]!, { ...q1.questions[0]!, id: 'q-two', question: '放在哪一节？' }] };
    render(<QuestionBox question={two} now={NOW} compact onAnswer={onAnswer} />);
    const [first, second] = screen.getAllByRole('listbox');
    fireEvent.click(within(first!).getByRole('option', { name: '包含' }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(within(second!).getByRole('option', { name: '不包含' }));
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
    expect(screen.getByText('已回答：包含 │ 不包含')).toBeTruthy();
    expect(screen.queryByRole('option')).toBeNull();
    flush(() => void vi.advanceTimersByTime(4900));
    expect(onAnswer).not.toHaveBeenCalled();
    flush(() => void vi.advanceTimersByTime(200));
    expect(onAnswer).toHaveBeenCalledWith({ [q1.questions[0]!.id]: ['包含'], 'q-two': ['不包含'] }, false);
  });
});
