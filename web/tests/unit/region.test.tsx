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

it('a slow read counts the wait, without a key that could not hurry it', () => {
  vi.useFakeTimers();
  render(show({ status: 'pending', data: undefined, isFetching: true, refetch: vi.fn() }));
  act(() => vi.advanceTimersByTime(12_000));
  expect(screen.getByRole('status').textContent).toBe('仍在读取 │ 已等待 12 秒');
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

it.each([
  ['agentd is away', new AgentdCallError(0, 'offline', 'agentd is unreachable', null, 'agentd is unreachable'), '后台服务未运行', false],
  ['agentd refuses it', new AgentdCallError(404, 'not_found', undefined, null, 'not_found'), '', false],
  ['agentd did not answer in time', new AgentdCallError(0, 'timeout', undefined, null, 'timeout'), '', true],
])('a failed read says why, and offers 重试 only where it helps: %s', (_name, error, why, helps) => {
  const refetch = vi.fn();
  render(<PageIssues>{show({ ...failed(), error, refetch })}</PageIssues>);
  const bar = screen.getByRole('alert');
  expect(bar.textContent).toContain(`读取会话失败：${why}`);
  const retry = screen.queryByRole('button', { name: '重试' });
  expect(retry != null).toBe(helps);
  if (retry) fireEvent.click(retry);
  expect(refetch).toHaveBeenCalledTimes(helps ? 1 : 0);
});

it('while agentd is away the page says so once: a section keeps its data, and one without any is neither busy nor failed', () => {
  render(<PageIssues offline>{show({ ...failed(), error: new AgentdCallError(0, 'offline', undefined, null, 'offline') })}{show(failed(['新对话']))}</PageIssues>);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(screen.getByText('新对话')).toBeTruthy();
});
