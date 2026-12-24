import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVALS, DELIVERIES, NOW, pick, QUESTIONS, TASKS } from '../../src/mock/fixtures';
import { DLV_T1_V2, Q1, S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';
import { AskPaper } from '../../src/pages/tasks/Papers';
import { settled } from './settled';
import { mountTaskDetail } from './taskDetailMount';
import { installBridge } from './tasksPageMount';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const OWN = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, started_at: NOW, cwd: '~/demo-app/app' };

it('one ⏎ approves a role call, never a dangerous one', async () => {
  const onDecide = vi.fn(() => Promise.resolve());
  const ask = { ...pick(QUESTIONS, Q1), interaction_kind: 'approval' as const, approval_answers: ['allow', 'deny'] as Array<'allow' | 'deny'>, preview: { source: 'agentd', title: null, kind: 'other', raw_input: { path: 'plan.md' } } };
  const { container, rerender } = render(<AskPaper item={{ ...ask, id: 'q-danger', dangerous: true }} onDecide={onDecide} />);
  const enter = () => act(async () => void fireEvent.keyDown(container.querySelector('[data-stub="ApprovalCard"]')!, { key: 'Enter' }));
  await enter();
  expect(onDecide).not.toHaveBeenCalled();
  rerender(<AskPaper item={ask} onDecide={onDecide} />);
  expect(screen.getByText('path：plan.md')).toBeTruthy();
  await settled();
  await enter();
  expect(onDecide).toHaveBeenCalledTimes(1);
});

describe('notes and messages', () => {
  it('two clicks on 继续 send one note', async () => {
    const { writes } = installBridge();
    mountTaskDetail({ ...pick(TASKS, T3), status: 'failed' }, {}, { note: true });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '换一个数据源' } });
    const go = screen.getByRole('button', { name: '继续' });
    fireEvent.click(go);
    fireEvent.click(go);
    await act(async () => {});
    expect(writes()).toHaveLength(1);
  });

  it.each([
    ['a refused message stays in the field', 409, null, '先跑测试'],
    ['text typed while a message is being sent stays', 202, '再看日志', '再看日志'],
    ['a sent message leaves the field', 202, null, ''],
  ])('%s', async (_, status, typed, left) => {
    let land!: () => void;
    installBridge((_m, p) => (p.endsWith('/messages') ? new Promise((r) => (land = () => r({ status, body: {}, ...(status === 409 ? { error: { code: 'busy' } } : {}) }))) : null));
    mountTaskDetail(pick(TASKS, T2), { sessions: [OWN], approvals: APPROVALS });
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: '向智能体会话发送消息' });
    fireEvent.change(field, { target: { value: '先跑测试' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(land).toBeTruthy());
    if (typed) fireEvent.change(field, { target: { value: typed } });
    await act(async () => land());
    await waitFor(() => expect(field.value).toBe(left));
  });
});

it('恢复至 v1 asks first, then writes that file back once', async () => {
  let land!: () => void;
  const { writes } = installBridge((_, p) => (p === '/agent/artifacts/revert' ? new Promise((r) => (land = () => r({ status: 200, body: { version: 3 } }))) : null));
  mountTaskDetail(pick(TASKS, T1), { deliveries: DELIVERIES });
  const file = within(screen.getByRole('group', { name: '产物' })).getByRole('button', { name: /2026-W44 周报/ });
  const restore = () => {
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole('menuitem', { name: /恢复至 v1/ }));
  };
  restore();
  const ask = await screen.findByRole('dialog', { name: /恢复至 v1/ });
  expect(writes()).toEqual([]);
  fireEvent.click(within(ask).getByRole('button', { name: '恢复版本' }));
  restore();
  expect(screen.queryByRole('dialog', { name: /恢复至 v1/ })).toBeNull();
  const v2 = pick(DELIVERIES, DLV_T1_V2);
  const a = v2.artifacts.find((x) => x.name === '2026-W44 周报.md')!;
  expect(writes()).toEqual([{ method: 'POST', path: '/agent/artifacts/revert', body: { run_id: v2.run_id, path: a.path } }]);
  await act(async () => land());
  await screen.findByText(/现为 v3/);
});

it.each([
  ['process_restarted', '后台服务重启时已中断'],
  ['shutdown', '后台服务重启时已中断'],
  ['plugin_off', '关闭「派发任务与定时任务」时已中断'],
  ['memory_changed', '任务已中断'],
])('an interrupted task names what stopped it: %s', async (reason, text) => {
  installBridge((_, p) => (p.endsWith('/detail') ? Promise.resolve({ status: 200, body: { run_ids: [], steps: [], failed: null, interrupted_reason: reason } }) : null));
  mountTaskDetail({ ...pick(TASKS, T3), status: 'interrupted' });
  await waitFor(() => expect(screen.getAllByRole('status').map((s) => s.textContent!.split(' │ ')[0])).toContain(text));
});
