import { act as flush, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { lingerMs } from '../../src/surfaces/desktop/comm/commReducer';
import { stubMatchMedia } from './mediaStub';

// System events in the notice strip, not in the bubble beside her head; the states without text (listening, a 屏幕识读
// receipt) draw nothing; and what shows first when several come at once.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
});

const NOW = 1_800_000_000_000;
type Card = StackPayload['cards'][number];

function mountBubble() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation(() => () => {});
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    feed.add(cb);
    return () => feed.delete(cb);
  });
  render(<BubbleRoot />);
  return {
    bridge,
    cards: (list: Card[]) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    line: (id: string, text: string, final = false) =>
      flush(async () => {
        const data = JSON.stringify({ line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason: null });
        feed.forEach((cb) => cb({ event: 'line', id, data }));
      }),
  };
}

const REMINDER: Card = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: NOW - 60_000, title: 'c1 组会', commitment_id: 'c1' };
const DONE: Card = { id: 'done-1', kind: 'notice', variant: 'done', at: NOW, title: '周报整理好了', task_id: null };
const FAILED: Card = { id: 'err-1', kind: 'error', at: NOW, task_id: 't2', title: '构建替换测试包', reason: '缺少 import' };
const USAGE: Card = { id: 'usage-1', kind: 'notice', variant: 'usage', at: NOW, title: '今日费用 $4.12 / $5.00，已到上限的 82%' };
const DENIED: Card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: NOW, phase: 'mic_denied', title: '麦克风被拒', text: '没有麦克风权限' };
const AVATAR: Card = { id: 'avatar-loading', kind: 'notice', variant: 'loading', at: NOW, phase: 'failed', title: '角色进程没能启动' };
const LISTENING: Card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: NOW, phase: 'listening', title: '正在录音', elapsed_s: 3 };
const LOOK: Card = { id: 'look-1', kind: 'notice', variant: 'look', at: NOW, title: '已识读：Xcode — AppDelegate.swift' };

const strip = () => document.querySelector<HTMLElement>('[data-strip]');
const bubble = () => document.querySelector<HTMLElement>('[data-bubble]');
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

describe('system events show in the notice strip', () => {
  it.each([
    ['a due reminder', REMINDER, 'remind', 'status'],
    ['a result', DONE, 'done', 'status'],
    ['a failed task', FAILED, 'error', 'alert'],
    ["the day's usage", USAGE, 'warn', 'status'],
    ['a denied microphone', DENIED, 'warn', 'status'],
    ['a failed avatar', AVATAR, 'error', 'alert'],
  ] as const)('%s is a strip of its kind, not a bubble', async (_name, card, tone, role) => {
    const b = mountBubble();
    await b.cards([card]);
    expect(bubble()).toBeNull();
    expect(strip()?.getAttribute('data-tone')).toBe(tone);
    expect(strip()?.getAttribute('role')).toBe(role);
    expect(strip()?.hasAttribute('data-region')).toBe(true);
  });

  it('a reminder\'s line under the strip says 提醒 and how long ago it came, with no clock time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 4 * 60_000);
    const b = mountBubble();
    await b.cards([REMINDER]);
    const foot = strip()!.querySelector('[data-g="label"]')!.parentElement!;
    expect(foot.textContent).toBe('提醒5 分前');
    expect(foot.querySelector('svg')).toBeNull();
  });

  it('the strips keep their actions: 打开, 查看详情', async () => {
    const b = mountBubble();
    await b.cards([DONE]);
    screen.getByRole('button', { name: '打开' });
    cleanup();
    const c = mountBubble();
    await c.cards([FAILED]);
    screen.getByRole('button', { name: '查看详情' });
    expect(strip()?.textContent).toContain('构建替换测试包：缺少 import');
  });

  it('a strip\'s ✕, half over its corner, takes clicks over its whole key, not only where it overlaps the strip', async () => {
    const b = mountBubble();
    await b.cards([DONE]);
    const region = screen.getByRole('button', { name: '关闭' }).closest('[data-region]');
    expect(region).not.toBe(strip());
    expect(strip()?.contains(region)).toBe(true);
  });
});

describe('states without text draw nothing', () => {
  it('a listening voice card draws no card', async () => {
    const b = mountBubble();
    await b.cards([LISTENING]);
    expect(bubble()).toBeNull();
    expect(strip()).toBeNull();
    expect(screen.queryByText('正在录音…')).toBeNull();
  });

  it('a 屏幕识读 receipt draws no card and still moves to native history after 4 s', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([LOOK]);
    expect(bubble()).toBeNull();
    expect(strip()).toBeNull();
    expect(said('已识读：Xcode — AppDelegate.swift')).toBeNull();
    await run(3900);
    expect(collapse).not.toHaveBeenCalled();
    await run(200);
    expect(collapse).toHaveBeenCalledWith('look-1');
  });
});

describe('what shows first', () => {
  const TEXT = '构建失败在第 42 行，补上分号再跑一次。';

  it('a due reminder waits while her line streams, and shows once the line is put away', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.line('l1', '构建失败在第 42 行，');
    await b.cards([REMINDER]);
    expect(said('构建失败在第 42 行，')).not.toBeNull();
    expect(strip()).toBeNull();
    await b.line('l1', '补上分号再跑一次。', true);
    // Finished, the line still is not pushed aside by the reminder that came while it streamed.
    expect(said(TEXT)).not.toBeNull();
    expect(strip()).toBeNull();
    await run(lingerMs(TEXT) + 100);
    expect(said(TEXT)).toBeNull();
    expect(strip()?.getAttribute('data-tone')).toBe('remind');
    expect(strip()?.textContent).toContain('c1 组会');
  });

  it('a result that comes while a reminder shows waits for it', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.cards([REMINDER]);
    expect(strip()?.getAttribute('data-tone')).toBe('remind');
    await b.cards([REMINDER, DONE]);
    expect(strip()?.getAttribute('data-tone')).toBe('remind');
    expect(said('周报整理好了')).toBeNull();
    await run(lingerMs('c1 组会') + 100);
    expect(strip()?.getAttribute('data-tone')).toBe('done');
    // A result stays 4 s.
    await run(3900);
    expect(said('周报整理好了')).not.toBeNull();
    await run(200);
    expect(said('周报整理好了')).toBeNull();
  });

  it('her streaming line takes the place of a result at once', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.cards([DONE]);
    expect(strip()?.getAttribute('data-tone')).toBe('done');
    await b.line('l1', '我看看。');
    expect(said('我看看。')).not.toBeNull();
    expect(said('周报整理好了')).toBeNull();
  });
});
