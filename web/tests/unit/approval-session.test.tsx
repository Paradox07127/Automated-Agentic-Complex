import { cleanup, fireEvent, render, screen, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { appNow } from '../../src/bridge/clock';
import type { Approval } from '../../src/domain';
import { ApprovalCard } from '../../src/features/approval';
import i18next from '../../src/i18n';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1, A2 } from '../../src/mock/fixtures/ids';
import '../../src/locales/en';
import { useCountdown } from '../../src/ui/useCountdown';
import { settled } from './settled';

afterEach(async () => { cleanup(); await i18next.changeLanguage('zh-Hans'); });

it.each([
  ['offered', false, true],
  ['not offered', false, false],
  ['for a dangerous call', true, false],
])('本对话都允许 %s', async (offer, dangerous, given) => {
  const approval = { ...pick(APPROVALS, A2), dangerous, scope_ok: offer !== 'not offered' };
  const decide = vi.fn();
  render(<ApprovalCard approval={approval} onDecide={decide} />);
  const box = screen.queryByRole('checkbox');
  expect(box != null).toBe(given);
  if (!box) return;
  fireEvent.click(box);
  await settled();
  fireEvent.click(screen.getByRole('button', { name: /^批准/ }));
  expect(decide.mock.calls[0]![0]).toBe('allow_session');
});

it('names what the grant covers with a hidden secret in the display language', async () => {
  await i18next.changeLanguage('en');
  const approval = { ...pick(APPROVALS, A2), dangerous: false, scope_ok: true, session_scope: { kind: 'other' as const, detail: 'curl -H "[已遮蔽:密钥]"' } };
  const { container } = render(<ApprovalCard approval={approval} />);
  expect(container.textContent).toContain('curl -H "[hidden: key]"');
});

it('counts whole seconds down, though agentd says parts of one', () => {
  expect(renderHook(() => useCountdown(583.888)).result.current).toBe(583);
});

it('counts from when the list was read, however late the card shows', () => {
  render(<ApprovalCard approval={{ ...pick(APPROVALS, A2), seconds_left: 50, fetched_at: appNow() - 20_000 }} />);
  expect(screen.getByRole('timer').textContent).toMatch(/ (30|29) /);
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
  dispatch: { target: 'codex', cwd: '/w/p', source: 'text', utterance: null, modes: ['read_only', 'workspace_write'], mode: 'read_only', once: false, cwd_from: { source: 'explicit' }, ...over },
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
  expect(said({ ...pick(APPROVALS, A2), session_scope: { kind: 'all_edits', detail: '/w' } })).toContain('改动工作区里的文件，删除、密钥文件和以点开头的文件除外');
  expect(said({ ...pick(APPROVALS, A2), session_scope: { kind: 'same_files', detail: 'a.swift\nb.swift' } })).toContain('a.swift、b.swift');
});

it('a lasting yes to a program says which one drives her unasked from then on, and that it gets what is said', () => {
  const text = said({ ...pick(APPROVALS, A2), session_scope: { kind: 'pilot', detail: 'my-agent' } });
  expect(text).toContain('自称「my-agent」的程序不用再问就能驱动');
  expect(text).toContain('它驱动时你说的话会发给它');
});

it('a dispatch card shows its directory, where the directory came from and what was said', () => {
  const focus = said(dispatch({ cwd_from: { source: 'focus', display_session: 'claude:5e10', state: 'thinking' } }));
  expect(focus).toContain('/w/p');
  expect(focus).toContain('取自焦点会话 claude:5e10（thinking）');
  const voice = said(dispatch({ source: 'voice', utterance: '让 Codex 修一下构建' }));
  expect(voice).toContain('让 Codex 修一下构建');
  expect(voice).toContain('指定的目录');
  expect(voice).toContain('以后在这个目录里派发任务不再询问');
  expect(said(dispatch({ once: true }))).toContain('只对这一次的任务有效');
});
