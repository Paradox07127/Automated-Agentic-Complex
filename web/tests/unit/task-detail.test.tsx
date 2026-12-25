import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVALS, NOW, pick, TASKS } from '../../src/mock/fixtures';
import { S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';
import { AskPaper } from '../../src/pages/tasks/Papers';
import { fromApproval } from '../../src/domain/adapt';
import { settled } from './settled';
import { mountTaskDetail } from './taskDetailMount';
import { installBridge } from './tasksPageMount';
import { WIRE_WORK_APPROVAL } from './workApproval';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const OWN = { id: S_C07A, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, started_at: NOW, cwd: '~/demo-app/app' };

it('one ⏎ approves a role call, never a dangerous one', async () => {
  const onDecide = vi.fn(() => Promise.resolve());
  const ask = fromApproval(WIRE_WORK_APPROVAL, NOW);
  const { container, rerender } = render(<AskPaper item={{ ...ask, id: 'q-danger', dangerous: true }} onDecide={onDecide} />);
  const enter = () => act(async () => void fireEvent.keyDown(container.querySelector('[data-stub="ApprovalCard"]')!, { key: 'Enter' }));
  await enter();
  expect(onDecide).not.toHaveBeenCalled();
  rerender(<AskPaper item={ask} onDecide={onDecide} />);
  expect(screen.getByText('path：~/Documents/开销/10 月.xlsx')).toBeTruthy();
  await settled();
  await enter();
  expect(onDecide).toHaveBeenCalledTimes(1);
});

describe('notes and messages', () => {
  it('two clicks on 继续 send one note', async () => {
    const { writes } = installBridge();
    mountTaskDetail({ ...pick(TASKS, T3), state: 'failed' }, {}, { note: true });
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
    installBridge((_m, p) => (p === `/work/${T2}/send` ? new Promise((r) => (land = () => r({ status, body: { id: T2, sent: 'later' }, ...(status === 409 ? { error: { code: 'session_busy' } } : {}) }))) : null));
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

it('shows the last six lines of a running session, and the ones before under a fold', async () => {
  const text = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行`);
  installBridge((_, p) => (p.startsWith(`/sessions/${S_C07A}/lines`) ? { status: 200, body: p.includes('after=') ? { lines: [], next: 8 } : { lines: text.map((t, i) => ({ seq: i + 1, text: t })), next: 8 } } : null));
  mountTaskDetail(pick(TASKS, T2), { sessions: [OWN] });
  await screen.findByText(/第 8 行/);
  expect(screen.queryByText(/第 2 行/)).toBeNull();
  expect(screen.getByText(/第 3 行/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /更早的输出/ }));
  expect((await screen.findByText(/第 2 行/)).textContent).toBe('› 第 1 行\n› 第 2 行');
});

it('恢复至 v1 asks first, then writes that file back once', async () => {
  let land!: () => void;
  const { writes } = installBridge((_, p) => (p === '/agent/artifacts/revert' ? new Promise((r) => (land = () => r({ status: 200, body: { version: 3 } }))) : null));
  mountTaskDetail(pick(TASKS, T1));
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
  const { run_id, path, version } = pick(TASKS, T1).files[0]!;
  expect(run_id).not.toBe(pick(TASKS, T1).run_id); // an earlier run wrote it
  expect(writes()).toEqual([{ method: 'POST', path: '/agent/artifacts/revert', body: { run_id, path, expected_version: version } }]);
  await act(async () => land());
  await screen.findByText(/现为 v3/);
});

it('opening a file marks it opened in its work', async () => {
  const { bridge, writes } = installBridge();
  vi.spyOn(bridge.open, 'artifact').mockResolvedValue('opened');
  mountTaskDetail(pick(TASKS, T1));
  fireEvent.click(within(screen.getByRole('group', { name: '产物' })).getByRole('button', { name: /2026-W44 周报/ }));
  await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${T1}/opened`, body: { path: pick(TASKS, T1).files[0]!.path } }]));
});

const said = () => screen.getAllByRole('status').map((s) => s.textContent!.replace(/ │ [\d:]+/, ''));

it.each([
  ['process_restarted', '后台服务重启时已中断'],
  ['shutdown', '后台服务重启时已中断'],
  ['restart', '后台服务重启时已中断'],
  ['plugin_off', '关闭「派发任务与定时任务」时已中断'],
  ['memory_changed', '任务已中断'],
  ['user_cancelled', '已停止 │ 已写入的文件将保留，可补充说明后继续执行此任务'],
])('stopped work names what stopped it: %s', (reason, text) => {
  installBridge();
  mountTaskDetail({ ...pick(TASKS, T3), state: 'stopped', reason, ended_at: NOW });
  expect(said()).toContain(text);
});

it('ended work of a coding engine shows what it said last, once', () => {
  installBridge();
  const task = { ...pick(TASKS, T1), engine: 'codex' as const, session_id: S_C07A, state: 'done' as const, summary: '已写入 x.txt' };
  mountTaskDetail(task, { sessions: [{ ...OWN, state: 'idle' }] });
  expect(screen.getByRole('region', { name: '任务结果' }).textContent).toBe('已写入 x.txt');
  cleanup();
  // The user's own session shows its last lines instead.
  mountTaskDetail({ ...task, id: S_C07A }, { sessions: [{ ...OWN, state: 'idle' }] });
  expect(screen.queryByRole('region', { name: '任务结果' })).toBeNull();
});

it('a dispatch stopped before its card was answered is not said to go on', () => {
  installBridge();
  mountTaskDetail({ ...pick(TASKS, T2), session_id: null, state: 'stopped', ended_at: NOW });
  expect(said()).toContain('已停止 │ 已写入的文件将保留，无法继续执行此任务');
});
