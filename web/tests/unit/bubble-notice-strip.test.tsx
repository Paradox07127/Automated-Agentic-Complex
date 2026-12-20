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

const strip = () => document.querySelector<HTMLElement>('[data-strip]');
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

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
});
