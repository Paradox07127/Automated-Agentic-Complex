import { cleanup, fireEvent, render, screen, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fromInteraction, type Approval } from '../../src/domain';
import { ApprovalCard, roleView } from '../../src/features/approval';
import { APPROVALS, NOW, pick } from '../../src/mock/fixtures';
import { A1, A2 } from '../../src/mock/fixtures/ids';
import { useCountdown } from '../../src/ui/useCountdown';
import { WIRE_INTERACTION_APPROVAL } from './interactionApproval';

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

it('counts whole seconds down, though agentd says parts of one', () => {
  expect(renderHook(() => useCountdown(583.888)).result.current).toBe(583);
});

it('says that agentd cut the content short, and how long it is', () => {
  const { container } = render(<ApprovalCard approval={{ ...pick(APPROVALS, A2), content_preview: 'line', content_truncated: true, content_len: 5000 }} />);
  expect(container.textContent).toMatch(/内容已截断.*5000/);
});

it('a deny carries the reason typed under 详情; Esc and keys of the input method decide nothing', () => {
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  const field = screen.getByRole('textbox', { name: '拒绝理由' });
  fireEvent.change(field, { target: { value: '换到 build 目录再跑' } });
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: '拒绝理由' })).toBeNull();
  expect(onDecide).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  fireEvent.keyDown(screen.getByRole('textbox', { name: '拒绝理由' }), { key: 'Enter' });
  expect(onDecide.mock.calls).toEqual([['deny', undefined, '换到 build 目录再跑']]);
});

const dispatch = (over: Partial<NonNullable<Approval['dispatch']>> = {}): Approval => ({
  ...pick(APPROVALS, A2), approval_kind: 'dispatch', display_session: null, cwd: null, scope_ok: false, session_scope: null,
  dispatch: { target: 'codex', cwd: '/w/p', source: 'text', utterance: null, modes: ['read_only', 'workspace_write'], mode: 'read_only', cwd_from: { source: 'explicit' }, ...over },
});
const said = (approval: Approval) => {
  const { container, unmount } = render(<ApprovalCard approval={approval} onOpenSession={() => {}} />);
  const text = container.textContent!;
  unmount();
  return text;
};

it('a dangerous call says which rule it hit', () => {
  expect(said(pick(APPROVALS, A1))).toContain('会递归删除文件夹');
});

it('a session grant says what later calls it lets through', () => {
  const all = said({ ...pick(APPROVALS, A2), session_scope: { kind: 'all_edits', detail: 'Bash(npm test)' } });
  expect(all).toContain('工作区内的所有编辑及 mkdir/touch/rm/rmdir/mv/cp/sed');
  expect(all).toContain('Bash(npm test)');
  expect(said({ ...pick(APPROVALS, A2), session_scope: { kind: 'same_files', detail: 'a.swift\nb.swift' } })).toContain('a.swift、b.swift');
});

it('a dispatch card shows its directory, where the directory came from and what was said', () => {
  const focus = said(dispatch({ cwd_from: { source: 'focus', display_session: 'claude:5e10', state: 'thinking' } }));
  expect(focus).toContain('/w/p');
  expect(focus).toContain('取自焦点会话 claude:5e10（thinking）');
  const voice = said(dispatch({ source: 'voice', utterance: '让 Codex 修一下构建' }));
  expect(voice).toContain('让 Codex 修一下构建');
  expect(voice).toContain('指定的目录');
});

it('an expired dispatch says nothing started and offers no terminal', () => {
  const text = said({ ...dispatch(), seconds_left: 0 });
  expect(text).toContain('任务未派发');
  expect(text).not.toContain('终端');
});
