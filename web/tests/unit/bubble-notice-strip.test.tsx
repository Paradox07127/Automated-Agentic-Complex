import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

const strip = () => document.querySelector<HTMLElement>('[data-strip]');
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

describe('states without text', () => {
  it('a listening voice card and a 屏幕识读 receipt draw nothing, and the next notice is not held back by them', async () => {
    const b = mountBubble();
    const listening: Card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: NOW, phase: 'listening', title: '正在录音' };
    const look: Card = { id: 'look-1', kind: 'notice', variant: 'look', at: NOW, title: '已识读：Xcode — AppDelegate.swift' };
    await b.cards([listening, look]);
    expect(strip()).toBeNull();
    expect(said('正在录音')).toBeNull();
    expect(said('已识读：Xcode — AppDelegate.swift')).toBeNull();
    expect(document.querySelector('[data-bubble]')).toBeNull();
    await b.cards([listening, look, DONE]);
    expect(strip()?.textContent).toContain('周报整理好了');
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
    // A due reminder has no time of its own: the result shows once 关闭 puts it away.
    await run(lingerMs('c1 组会') + 100);
    expect(strip()?.getAttribute('data-tone')).toBe('remind');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(strip()?.getAttribute('data-tone')).toBe('done');
    // A result stays 4 s.
    await run(3900);
    expect(said('周报整理好了')).not.toBeNull();
    await run(200);
    expect(said('周报整理好了')).toBeNull();
  });

  it('a brief notice, such as what an outside program asked her to pass on, shows in the strip and goes after its time', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.cards([{ id: 'announce-9', kind: 'notice', variant: 'brief', at: NOW, title: '构建好了', body: '可以发布了' }]);
    expect(strip()?.textContent).toContain('构建好了');
    expect(strip()?.textContent).toContain('可以发布了');
    await run(lingerMs('构建好了可以发布了') + 100);
    expect(said('构建好了')).toBeNull();
  });
});
