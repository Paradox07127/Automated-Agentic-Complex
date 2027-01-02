import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useComm } from '../../src/surfaces/desktop/comm/useComm';
import { desktopHarness } from './desktopHarness';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('a reply that stays quiet for ten minutes still comes, and says while the network is lost', async () => {
  vi.useFakeTimers();
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(false));
  const bar = () => result.current[0].bars[0];
  await h.push.accepted('a');
  await h.push.event('agent_run', { run_id: 'a', phase: 'reconnecting', work_kind: 'foreground' });
  act(() => void vi.advanceTimersByTime(600_000));
  expect(bar()).toMatchObject({ phase: 'thinking', offline: true });
  await h.push.event('agent_run', { run_id: 'a', phase: 'reconnected', work_kind: 'foreground' });
  await h.push.line('a', '先说');
  act(() => void vi.advanceTimersByTime(600_000));
  expect(bar()).toMatchObject({ phase: 'streaming', text: '先说', offline: false });
});

it('a late word of an answer the next one took the place of does not take the bar back', async () => {
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(false));
  const shown = () => result.current[0].bars.map((b) => [b.id, b.text]);
  await h.push.accepted('a');
  await h.push.line('a', '先说的');
  await h.push.accepted('b');
  await h.push.line('a', '半句', { final: true, cancelled: true });
  expect(shown()).toEqual([['b', '']]);
  await h.push.accepted('c');
  await h.push.line('b', '迟到', { final: true, cancelled: true });
  expect(shown()).toEqual([['c', '']]);
  expect(result.current[0].before.map((b) => b.text)).toEqual(['先说的']);
});

it('an answer that is only blank says that it came empty', async () => {
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(false));
  await h.push.accepted('a');
  await h.push.line('a', ' \n');
  expect(result.current[0].bars[0]?.phase).toBe('thinking');
  await h.push.line('a', '', { final: true });
  expect(result.current[0].bars[0]).toMatchObject({ phase: 'error', error: 'empty_reply' });
});

it('the bar follows the voice that says the rest after the first was cut', async () => {
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(false));
  await h.push.line('a', '先看一下。', { speak: true, utterance_id: 'u1' });
  await h.push.line('a', '看完了。', { speak: true, utterance_id: 'u2' });
  expect(result.current[0].bars[0]).toMatchObject({ text: '先看一下。看完了。', utterance: 'u2' });
});

it('keeps the sticker on a reply with words and on a sticker-only reply', async () => {
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(false));
  await h.push.line('a', '不客气。', { final: true, sticker: 'wave' });
  expect(result.current[0].bars[0]).toMatchObject({ text: '不客气。', phase: 'linger', sticker: 'wave' });
  await h.push.accepted('b');
  await h.push.line('b', '', { final: true, sticker: 'tea' });
  expect(result.current[0].bars[0]).toMatchObject({ id: 'b', text: '', phase: 'linger', sticker: 'tea' });
});
