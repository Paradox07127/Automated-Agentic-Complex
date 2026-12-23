import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuestionBox } from '../../src/features/approval';
import { NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { Q1 } from '../../src/mock/fixtures/ids';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const q1 = pick(QUESTIONS, Q1);
const id = q1.questions[0]!.id;
const choose = (name: string) => fireEvent.click(screen.getByRole('option', { name }));
const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

it('a picked answer can be undone for 5 s, then goes once', async () => {
  const onAnswer = vi.fn();
  render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
  choose('不包含');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await pass(10_000);
  expect(onAnswer).not.toHaveBeenCalled();
  choose('包含');
  await pass(4900);
  expect(onAnswer).not.toHaveBeenCalled();
  await pass(10_000);
  expect(onAnswer.mock.calls).toEqual([[{ [id]: ['包含'] }, false]]);
});

it.each(['the window', 'the card'])('a held answer goes at once and once when %s goes', async (what) => {
  const onAnswer = vi.fn();
  const { unmount } = render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
  choose('包含');
  if (what === 'the card') unmount();
  else await act(async () => void window.dispatchEvent(new Event('pagehide')));
  await pass(10_000);
  expect(onAnswer.mock.calls).toEqual([[{ [id]: ['包含'] }, what === 'the card']]);
});

it('takes no second answer while the first is on its way, and can be answered again when it did not go through', async () => {
  let done = () => {};
  const onAnswer = vi.fn(() => new Promise<void>((r) => (done = r)));
  render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
  choose('包含');
  await pass(5000);
  expect(screen.queryByRole('option')).toBeNull();
  await act(async () => done());
  expect(screen.getAllByRole('option')).toHaveLength(3);
});

it('two questions go together, by 提交回答', async () => {
  const onAnswer = vi.fn();
  render(<QuestionBox question={{ ...q1, questions: [q1.questions[0]!, { ...q1.questions[0]!, id: 'q-two', question: '放在哪一节？' }] }} now={NOW} onAnswer={onAnswer} />);
  const [first, second] = screen.getAllByRole('listbox');
  fireEvent.click(within(first!).getByRole('option', { name: '包含' }));
  fireEvent.click(within(second!).getByRole('option', { name: '不包含' }));
  await pass(10_000);
  expect(onAnswer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
  await pass(5000);
  expect(onAnswer).toHaveBeenCalledWith({ [id]: ['包含'], 'q-two': ['不包含'] }, false);
});
