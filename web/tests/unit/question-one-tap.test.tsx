import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QuestionBox } from '../../src/features/approval';
import { fromInteraction } from '../../src/domain';
import { NOW, pick, QUESTIONS, WIRE_INTERACTIONS } from '../../src/mock/fixtures';
import { Q1 } from '../../src/mock/fixtures/ids';

afterEach(cleanup);

const q1 = pick(QUESTIONS, Q1);
const id = q1.questions[0]!.id;
const choose = (name: string) => fireEvent.click(screen.getByRole('option', { name }));

it('a picked option is the answer at once; none other goes while it is on its way, and one can when it did not go through', async () => {
  let done = () => {};
  const onAnswer = vi.fn(() => new Promise<void>((r) => (done = r)));
  render(<QuestionBox question={q1} now={NOW} onAnswer={onAnswer} />);
  choose('包含');
  choose('不包含');
  expect(onAnswer.mock.calls).toEqual([[{ [id]: ['包含'] }]]);
  await act(async () => done());
  choose('不包含');
  expect(onAnswer).toHaveBeenLastCalledWith({ [id]: ['不包含'] });
});

it('says how long it has waited from the first minute on', () => {
  const card = (waited: number) => <QuestionBox question={{ ...q1, since: NOW - waited }} now={NOW} onAnswer={() => {}} />;
  const { rerender } = render(card(59_000));
  expect(screen.queryByText(/已等待/)).toBeNull();
  rerender(card(60_000));
  expect(screen.getByText('已等待 1 分')).toBeTruthy();
});

it('two questions go together, by 提交回答', () => {
  const onAnswer = vi.fn();
  render(<QuestionBox question={{ ...q1, questions: [q1.questions[0]!, { ...q1.questions[0]!, id: 'q-two', question: '放在哪一节？' }] }} now={NOW} onAnswer={onAnswer} />);
  const [first, second] = screen.getAllByRole('listbox');
  fireEvent.click(within(first!).getByRole('option', { name: '包含' }));
  fireEvent.click(within(second!).getByRole('option', { name: '不包含' }));
  expect(onAnswer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
  expect(onAnswer).toHaveBeenCalledWith({ [id]: ['包含'], 'q-two': ['不包含'] });
});

it('a question she could not go on with says why, and 继续 sends the answer agentd kept', () => {
  const onAnswer = vi.fn();
  const [w] = WIRE_INTERACTIONS;
  const back = fromInteraction({ ...w!, answer: { answers: { [id]: ['包含', '只写结论'] }, error: 'product_login_required' } }, NOW);
  render(<QuestionBox question={back} now={NOW} onAnswer={onAnswer} />);
  expect(screen.getByRole('alert').textContent).toBe('未能继续执行：尚未在应用内登录该 AI 引擎，或登录已过期');
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  expect(onAnswer).toHaveBeenCalledWith({ [id]: ['包含', '只写结论'] });
});
