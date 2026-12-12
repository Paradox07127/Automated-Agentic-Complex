import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { bubbleCards } from '../../src/surfaces/desktop/bubble/demo';
import { lingerMs } from '../../src/surfaces/desktop/comm/commReducer';
import { stubMatchMedia } from './mediaStub';

// The bubble's layers (✕ on the card's corner, the time line along its bottom edge under nothing it covers, the hover row
// on top), the card and the status column as drag regions, and the 对话气泡 / 气泡透明度 settings.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
});

type Card = StackPayload['cards'][number];
const SAMPLED = 1_800_000_000;
const NOW = SAMPLED * 1000;
const OWN = { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟', dwell_min: 12 };
const THOUGHT = { id: 't1', text: '测试又红了，像是同一个超时。', offer: null, reply: null, reason: 'error', at: SAMPLED, session_id: null };
const REMINDER: Card = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: NOW - 60_000, title: 'c1 组会', commitment_id: 'c1' };
const DONE: Card = { id: 'done-1', kind: 'notice', variant: 'done', at: NOW, title: '周报整理好了', task_id: null };
/** The bubble's own demo approval, read before the bridge is installed. */
const APPROVAL = bubbleCards('confirm')!.cards[0]!;
/** The card's corner radius (HeadBubble `R`) and ✕'s size (Bubble.module.css `.x`). */
const R = 16;
const X = 22;

const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1, backoff: null }, avatar: { state: 'running', pid: 2, backoff: null }, voice: 'on' }, computerUseActive: false, plugins: ['light_ai'], ...extra,
});

function mountBubble(desktop: Partial<DesktopState> = {}) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let presence: ((raw: unknown) => void) | null = null;
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => ((presence = cb), () => {}));
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => (cb(state(desktop)), () => {}));
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => ((cards = cb), () => {}));
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
  const unread = vi.spyOn(bridge.desktop, 'unread');
  const regions = vi.spyOn(bridge.window, 'setInteractiveRegions');
  render(<BubbleRoot />);
  return {
    unread,
    regions,
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    cards: (list: Card[]) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    line: (id: string, text: string, final = false, reason: unknown = null) =>
      flush(async () => {
        const data = JSON.stringify({ line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason });
        feed.forEach((cb) => cb({ event: 'line', id, data }));
      }),
  };
}

const presenceOf = (extra: Record<string, unknown> = {}) => ({ sampled_at: SAMPLED, proactive_speech: true, thought: null, role: { state: 'idle', run_id: 'r1', since: SAMPLED - 60 }, ...extra });
const card = () => document.querySelector<HTMLElement>('[data-bubble]')!;
/** The card's own parts, top to bottom of its paint order. */
const parts = () => [...card().children] as HTMLElement[];
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });

describe('the bubble card in layers', () => {
  it('puts ✕, the game close key, outside its top right corner, its centre on the rounded corner, and reports it as a region once shown', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.line('l1', '构建失败在第 42 行，补上分号再跑一次。', true);
    expect(screen.getByRole('button', { name: '关闭' }).closest('[data-stub="CloseKey"]')).not.toBeNull();
    const x = screen.getByRole('button', { name: '关闭' }).closest<HTMLElement>('[data-region]')!;
    const holder = x.parentElement!;
    expect(holder.parentElement).toBe(card());
    // The corner's arc at 45°, ✕'s centre on it: half of ✕ out past the top and the right edge.
    const onArc = R * (1 - Math.SQRT1_2);
    expect(parseFloat(holder.style.top) + X / 2).toBeCloseTo(onArc, 1);
    expect(parseFloat(holder.style.right) + X / 2).toBeCloseTo(onArc, 1);
    expect(parseFloat(holder.style.top)).toBeLessThan(0);

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this === x ? DOMRect.fromRect({ x: 330, y: 16, width: X, height: X }) : DOMRect.fromRect({ x: 16, y: 22, width: 320, height: 80 });
    });
    fireEvent.mouseEnter(card());
    await flush(async () => {});
    expect(card().hasAttribute('data-open')).toBe(true);
    expect(b.regions.mock.calls.at(-1)?.[0]).toContainEqual({ x: 330, y: 16, width: X, height: X });
  });

  it('draws the time line after the text and the one action, under ✕ and the hover row, never inside them', async () => {
    const b = mountBubble();
    await b.cards([]);
    await b.presence(presenceOf());
    await b.line('l1', '构建失败在第 42 行，补上分号再跑一次。', true, OWN);
    const timer = document.querySelector<HTMLElement>('[data-bubble-timer]')!;
    expect(timer.parentElement).toBe(card());
    const text = said('构建失败在第 42 行，补上分号再跑一次。')!;
    const body = parts().find((p) => p.contains(text))!;
    const x = screen.getByRole('button', { name: '关闭' }).closest('[data-region]')!.parentElement!;
    const acts = document.querySelector('[data-bubble-acts]')!.parentElement!;
    const at = (el: Element) => parts().indexOf(el as HTMLElement);
    expect(at(body)).toBeLessThan(at(timer));
    expect(at(timer)).toBeLessThan(at(x));
    expect(at(x)).toBeLessThan(at(acts));
  });

  it('keeps the one action (打开) inside the card above the time line', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.cards([DONE]);
    const strip = document.querySelector<HTMLElement>('[data-strip]')!;
    const timer = strip.querySelector('[data-bubble-timer]')!;
    const one = screen.getByRole('button', { name: '打开' });
    const kids = [...strip.children];
    const of = (el: Element) => kids.findIndex((k) => k.contains(el));
    expect(of(one)).toBeLessThan(of(timer));
    expect(timer.contains(one)).toBe(false);
  });

  it('drags by the whole card, the only drag region on the page, without hovering', async () => {
    const b = mountBubble();
    await b.presence(presenceOf({ thought: THOUGHT }));
    await flush(async () => {});
    expect([...document.querySelectorAll('[data-drag]')]).toEqual([card()]);
    expect(b.regions.mock.calls.at(-1)?.[0].some((r) => r.drag === true)).toBe(true);
  });
});

describe('对话气泡 off', () => {
  it('draws none of her lines or thoughts, and her own finished line goes unread at once', async () => {
    const b = mountBubble({ showBubble: false });
    await b.presence(presenceOf({ thought: THOUGHT }));
    expect(said(THOUGHT.text)).toBeNull();
    expect(b.unread).toHaveBeenCalledWith({ kind: 'thought', id: 't1', text: THOUGHT.text });
    await b.line('d-pro', '要不要我帮你把报错整理一下？', false, OWN);
    expect(said('要不要我帮你把报错整理一下？')).toBeNull();
    expect(b.unread).toHaveBeenCalledTimes(1);
    await b.line('d-pro', '', true, OWN);
    expect(said('要不要我帮你把报错整理一下？')).toBeNull();
    expect(b.unread).toHaveBeenLastCalledWith({ kind: 'line', id: 'd-pro', text: '要不要我帮你把报错整理一下？' });
    expect(document.querySelector('[data-bubble]')).toBeNull();
  });

  it('still shows a due reminder in its strip and an approval', async () => {
    const b = mountBubble({ showBubble: false });
    await b.presence(presenceOf());
    await b.cards([REMINDER]);
    expect(document.querySelector('[data-strip]')?.textContent).toContain('c1 组会');
    await b.cards([APPROVAL]);
    expect(screen.getByRole('alertdialog', { name: /^待批准：/ })).not.toBeNull();
  });

  it('a reply the user waits for is not reported unread', async () => {
    vi.useFakeTimers();
    const b = mountBubble({ showBubble: false });
    await b.presence(presenceOf());
    await b.line('c1', '我先去看看日志。', true);
    await flush(async () => vi.advanceTimersByTime(lingerMs('我先去看看日志。') + 100));
    expect(said('我先去看看日志。')).toBeNull();
    expect(b.unread).not.toHaveBeenCalled();
  });
});

describe('气泡透明度', () => {
  const alpha = () => document.querySelector<HTMLElement>('[data-surface-root]')!.style.getPropertyValue('--bubble-a');

  it('sets the bubble page\'s fill alpha, 0.9 without a setting', async () => {
    mountBubble({ bubbleOpacity: 0.7 });
    await flush(async () => {});
    expect(alpha()).toBe('0.7');
    cleanup();
    mountBubble();
    await flush(async () => {});
    expect(alpha()).toBe('0.9');
  });

  it('sets the status column\'s fill alpha too', async () => {
    mountChip({ bubbleOpacity: 0.6 });
    await flush(async () => {});
    expect(alpha()).toBe('0.6');
  });
});

function mountChip(desktop: Partial<DesktopState> = {}) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/chip';
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => (cb(state(desktop)), () => {}));
  render(<ChipRoot />);
}

describe('the status column', () => {
  it('drags by its icon column, its marks clickable regions inside it', async () => {
    mountChip();
    await flush(async () => {});
    const drags = [...document.querySelectorAll<HTMLElement>('[data-surface-root="chip"] [data-drag]')];
    expect(drags).toHaveLength(1);
    expect(drags[0]!.querySelectorAll('[data-region]').length).toBeGreaterThan(0);
  });
});
