import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { logIds, useLogs } from '../../src/pages/trace/useLogs';
import type { LogRead } from '../../src/bridge/logs';
import type { LogLine } from '../../../protocol/ui-bridge/shell.mts';

it('keeps one read in flight and retries a failed cursor without a separate sources request', async () => {
  vi.useFakeTimers();
  const bridge = createFakeBridge({ surface: 'main', still: true, routes: [] });
  window.agenticComplex = bridge;
  const empty: LogRead = { lines: [], cursor: { agentd: 10 }, truncated: [] };
  const read = vi.spyOn(bridge.logs, 'read').mockResolvedValue(empty);
  const sources = vi.spyOn(bridge.logs, 'sources').mockResolvedValue({ sources: [], dirs: { support: '', web: '' } });
  const hook = renderHook(() => useLogs(true, true));
  try {
    await act(async () => {});
    expect(hook.result.current.status).toBe('ok');
    expect(read).toHaveBeenCalledTimes(logIds().length);
    let fail!: (e: Error) => void;
    read.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).toHaveBeenCalledTimes(logIds().length + 1);
    await act(async () => fail(new Error('disconnected')));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(read).toHaveBeenCalledTimes(logIds().length + 2);
    expect(read.mock.lastCall?.[0].after).toEqual({ agentd: 10 });
    expect(read.mock.lastCall?.[0].includeSources).toBe(true);
    expect(sources).toHaveBeenCalledTimes(1);
  } finally {
    hook.unmount();
    vi.useRealTimers();
    delete window.agenticComplex;
  }
});

it('shows a read failure once the poll keeps failing, and keeps the lines a rotated file reads again apart', async () => {
  vi.useFakeTimers();
  const bridge = createFakeBridge({ surface: 'main', still: true, routes: [] });
  window.agenticComplex = bridge;
  const ui = (off: number): LogLine => ({ source: 'ui', off, at: off, level: 'info', text: `ui ${off}`, more: [], turn: null });
  const read = vi.spyOn(bridge.logs, 'read').mockImplementation(async (q) => (q.sources?.[0] === 'ui' && !q.after
    ? { lines: [ui(0), ui(10)], cursor: { ui: 20 }, truncated: [] } : { lines: [], cursor: {}, truncated: [] }));
  vi.spyOn(bridge.logs, 'sources').mockResolvedValue({ sources: [], dirs: { support: '', web: '' } });
  const hook = renderHook(() => useLogs(true, true));
  try {
    await act(async () => {});
    read.mockResolvedValueOnce({ lines: [ui(0)], cursor: { ui: 10 }, truncated: [] });
    await act(() => vi.advanceTimersByTimeAsync(1500));
    const keys = hook.result.current.lines.map((l) => l.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    read.mockRejectedValue(Object.assign(new Error("internal: EACCES: permission denied, open '/Users/me/agentd.log'"), { code: 'internal' }));
    await act(() => vi.advanceTimersByTimeAsync(1500 * 3));
    expect(hook.result.current.status).toBe('error');
    // No raw bridge text: the view says the host is not answering instead.
    expect(hook.result.current.error).toBeNull();
  } finally {
    hook.unmount();
    vi.useRealTimers();
    delete window.agenticComplex;
  }
});

it('a first read that fails shows the shell’s own sentence, never the raw bridge text', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true, routes: [] });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.logs, 'sources').mockResolvedValue({ sources: [], dirs: { support: '', web: '' } });
  const read = vi.spyOn(bridge.logs, 'read').mockRejectedValue(Object.assign(new Error("internal: EACCES: permission denied, open '/Users/me/agentd.log'"), { code: 'internal' }));
  const hook = renderHook(() => useLogs(true, false));
  let again: ReturnType<typeof renderHook<ReturnType<typeof useLogs>, unknown>> | undefined;
  try {
    await act(async () => {});
    expect(hook.result.current.status).toBe('error');
    expect(hook.result.current.error).toBeNull();
    read.mockRejectedValue(Object.assign(new Error('failed: 找不到应用数据目录'), { code: 'failed', detail: '找不到应用数据目录' }));
    again = renderHook(() => useLogs(true, false));
    await act(async () => {});
    expect(again.result.current.error).toBe('找不到应用数据目录');
  } finally {
    hook.unmount();
    again?.unmount();
    delete window.agenticComplex;
  }
});

it('stops reading when no view needs logs or while the window is hidden, and resumes the prior cursor', async () => {
  vi.useFakeTimers();
  const bridge = createFakeBridge({ surface: 'main', still: true, routes: [] });
  window.agenticComplex = bridge;
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const read = vi.spyOn(bridge.logs, 'read').mockResolvedValue({ lines: [], cursor: { agentd: 40 }, truncated: [] });
  const hook = renderHook(({ enabled }) => useLogs(enabled, true), { initialProps: { enabled: false } });
  try {
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).not.toHaveBeenCalled();
    hook.rerender({ enabled: true });
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(logIds().length);
    visibility.mockReturnValue(true);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).toHaveBeenCalledTimes(logIds().length);
    visibility.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(logIds().length + 1);
    expect(read.mock.lastCall?.[0].after).toEqual({ agentd: 40 });
  } finally {
    hook.unmount();
    visibility.mockRestore();
    vi.useRealTimers();
    delete window.agenticComplex;
  }
});
