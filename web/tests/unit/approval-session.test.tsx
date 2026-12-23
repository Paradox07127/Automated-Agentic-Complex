import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fromInteraction } from '../../src/domain';
import { ApprovalCard, roleView } from '../../src/features/approval';
import { APPROVALS, NOW, pick, WIRE_INTERACTION_APPROVAL } from '../../src/mock/fixtures';
import { A1, A2 } from '../../src/mock/fixtures/ids';

afterEach(cleanup);

it.each([
  ['offered', false, true],
  ['not offered', false, false],
  ['for a dangerous call', true, false],
])('本对话都允许 %s', (offer, dangerous, given) => {
  const offered = offer !== 'not offered';
  const labels = offered ? ['允许', '本对话都允许', '拒绝'] : ['允许', '拒绝'];
  const item = fromInteraction({ ...WIRE_INTERACTION_APPROVAL, data: {
    ...WIRE_INTERACTION_APPROVAL.data!, dangerous, questions: [{ id: 'decision', question: '允许？', options: labels.map((label) => ({ label })) }],
    approval_answers: offered ? ['allow', 'allow_session', 'deny'] : ['allow', 'deny'],
  } }, NOW);
  const decide = vi.fn();
  render(<ApprovalCard view={roleView(item)} onDecide={decide} />);
  const box = screen.queryByRole('checkbox');
  expect(box != null).toBe(given);
  if (!box) return;
  fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: /^批准/ }));
  expect(decide.mock.calls[0]![0]).toBe('allow_session');
});

it('says that agentd cut the content short, and how long it is', () => {
  const { container } = render(<ApprovalCard approval={{ ...pick(APPROVALS, A2), content_preview: 'line', content_truncated: true, content_len: 5000 }} />);
  expect(container.textContent).toMatch(/内容已截断.*5000/);
});

it('a deny carries the reason typed under 详情; keys of the input method decide nothing', () => {
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  const field = screen.getByRole('textbox', { name: '拒绝理由' });
  fireEvent.change(field, { target: { value: '换到 build 目录再跑' } });
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
  expect(onDecide).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onDecide.mock.calls).toEqual([['deny', undefined, '换到 build 目录再跑']]);
});
