import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import { PageIssues, Region, type RegionSource } from '../../src/ui';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const AT = new Date(2026, 9, 29, 14, 31).getTime();
const list = (d: string[]) => <p>{d.join()}</p>;
const show = (q: RegionSource<string[]>, what = '会话') => <Region q={q} what={what}>{list}</Region>;
const failed = (data?: string[]): RegionSource<string[]> => ({ status: 'error', data, error: new Error('后台没有响应'), dataUpdatedAt: data ? AT : 0 });

it('a slow read counts the wait and offers 重试', () => {
  vi.useFakeTimers();
  const refetch = vi.fn();
  render(show({ status: 'pending', data: undefined, isFetching: true, refetch }));
  act(() => vi.advanceTimersByTime(12_000));
  expect(screen.getByRole('status').textContent).toBe('仍在读取 │ 已等待 12 秒 │ 重试');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(refetch).toHaveBeenCalled();
});

it('a failed read keeps the old data, and the page says once why and from when it is', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: AT + 24 * 3600_000 });
  render(<PageIssues>{show(failed(['新对话']))}{show(failed(['整理周报']), '任务')}</PageIssues>);
  const [bar, ...more] = screen.getAllByRole('alert');
  expect(more).toEqual([]);
  expect(bar?.textContent).toContain('读取会话、任务失败：后台没有响应');
  expect(bar?.textContent).toContain('以下为 10月29日 14:31 的缓存数据');
  expect(screen.getByText('新对话')).toBeTruthy();
});

it('a failed read without data says why in the page language and offers 重试', () => {
  const refetch = vi.fn();
  render(show({ ...failed(), error: new AgentdCallError(0, 'offline', 'agentd is unreachable', null, 'agentd is unreachable'), refetch }));
  expect(screen.getByRole('alert').textContent).toBe('无法读取会话：后台服务未运行 │ 重试');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(refetch).toHaveBeenCalled();
});
