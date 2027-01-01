import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { useLogs } from '../../src/pages/trace/useLogs';
import { reasonOf } from '../../src/ui';
import type { LogLine } from '../../../protocol/ui-bridge/shell.mts';

const raw = Object.assign(new Error("internal: EACCES: permission denied, open '/Users/me/agentd.log'"), { code: 'internal' });
let bridge: ReturnType<typeof createFakeBridge>;

beforeEach(() => {
  vi.useFakeTimers();
  bridge = createFakeBridge({ surface: 'main', still: true, routes: [] });
  window.agenticComplex = bridge;
});

afterEach(() => {
  vi.useRealTimers();
  delete window.agenticComplex;
});

it('keeps the lines a rotated file reads again apart, and says the logs cannot be read once the poll keeps failing, never the raw bridge text', async () => {
  const ui = (off: number): LogLine => ({ source: 'ui', off, at: off, level: 'info', text: `ui ${off}`, more: [], turn: null });
  const read = vi.spyOn(bridge.logs, 'read').mockImplementation(async (q) => ({ lines: q.sources?.[0] === 'ui' ? [ui(0), ui(10)] : [], cursor: {}, truncated: [] }));
  const { result } = renderHook(() => useLogs(true, true));
  await act(async () => {});
  read.mockResolvedValueOnce({ lines: [ui(0)], cursor: { ui: 10 }, truncated: [] });
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(new Set(result.current.lines.map((l) => l.key)).size).toBe(3);
  read.mockRejectedValue(raw);
  await act(() => vi.advanceTimersByTimeAsync(1500 * 3));
  expect(result.current).toMatchObject({ status: 'error' });
  expect(reasonOf(result.current.error)).toBe('原因未知。请再试一次；反复出现时在「诊断」复制诊断信息');
});

it('a paused view keeps the lines it stands on however many more the files get', async () => {
  const line = (off: number): LogLine => ({ source: 'ui', off, at: off, level: 'info', text: `ui ${off}`, more: [], turn: null });
  const read = vi.spyOn(bridge.logs, 'read').mockImplementation(async (q) => ({ lines: q.sources?.[0] === 'ui' ? [line(0), line(1)] : [], cursor: {}, truncated: [] }));
  const { result, rerender } = renderHook(({ paused }) => useLogs(true, true, null, paused ? (l) => l.seq <= 2 : null), { initialProps: { paused: true } });
  await act(async () => {});
  const more = async (from: number) => {
    read.mockResolvedValueOnce({ lines: Array.from({ length: 3000 }, (_, i) => line(from + i)), cursor: {}, truncated: [] });
    await act(() => vi.advanceTimersByTimeAsync(1500));
  };
  await more(10);
  expect(result.current.lines.slice(0, 3).map((l) => l.off)).toEqual([0, 1, 10]);
  rerender({ paused: false });
  await more(5000);
  expect(result.current.lines.map((l) => l.off)).toEqual(Array.from({ length: 3000 }, (_, i) => 5000 + i));
});

it.each([
  [raw, '原因未知。请再试一次；反复出现时在「诊断」复制诊断信息'],
  [Object.assign(new Error('failed: 找不到应用数据目录'), { code: 'failed', detail: '找不到应用数据目录' }), '找不到应用数据目录'],
])('a first read that fails shows only a sentence the shell wrote', async (failure, shown) => {
  vi.spyOn(bridge.logs, 'read').mockRejectedValue(failure);
  const { result } = renderHook(() => useLogs(true, false));
  await act(async () => {});
  expect(result.current).toMatchObject({ status: 'error' });
  expect(reasonOf(result.current.error)).toBe(shown);
});
