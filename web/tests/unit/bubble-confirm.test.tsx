import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopAnchor, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { CONFIRM_MS } from '../../src/features/approval/ApprovalCard';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { bubbleCards } from '../../src/surfaces/desktop/bubble/demo';
import { DECLINED_TOAST } from '../../src/surfaces/stack/useStackActions';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

// 要你批准 on the white paper card beside her head: 详情 lands where an open plug-in shows it, and a dangerous one wears the red tape.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

type Card = StackPayload['cards'][number];

function mountBubble(plugins = '') {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = plugins ? `#/bubble?plugins=${plugins}` : '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  render(<BubbleRoot />);
  return { bridge, cards: (list: Card[]) => flush(async () => cards?.({ now: Date.now(), cards: list, history: [] })) };
}

/** The bubble's own demo approvals, read before the bridge is installed. */
const demoCard = (demo: string): Card => bubbleCards(demo)!.cards[0]!;

describe('the bubble approval card', () => {
  async function details(plugins: string) {
    const approval = demoCard('confirm');
    const b = mountBubble(plugins);
    const open = vi.spyOn(b.bridge.window, 'openMain').mockImplementation(() => {});
    await b.cards([approval]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    fireEvent.click(within(card).getByRole('button', { name: '详情' }));
    expect(open).toHaveBeenCalledTimes(1);
    return open.mock.calls[0]![0];
  }

  it('详情 with AI 对话 alone opens the 每日简报 switch, not its 已关闭 page', async () => {
    const route = await details('');
    expect(route.startsWith('/settings?')).toBe(true);
    const q = new URLSearchParams(route.slice(route.indexOf('?') + 1));
    expect(q.get('item')).toBe('plugins.daily_brief');
    expect(q.get('focus')).toBe('set-plugins.daily_brief');
  });

  it('详情 with 派发任务与定时任务 on and 每日简报 off opens the tasks page', async () => {
    const route = await details('light_ai,personal_agent');
    expect(route).toMatch(/^\/tasks\?(still=1)?$/);
  });

  it('详情 with 每日简报 on opens it on the approval itself', async () => {
    const approval = demoCard('confirm');
    const route = await details('light_ai,daily_brief');
    expect(route.startsWith('/overview?')).toBe(true);
    const q = new URLSearchParams(route.slice(route.indexOf('?') + 1));
    expect(q.get('focus')).toBe(`item-${approval.id}`);
    expect(q.get('sel')).toBe(approval.id);
  });

  it('offers 本对话都允许 between 拒绝 and 批准 where the main window does, and decides allow_session with it', async () => {
    const plain = demoCard('confirm') as Extract<Card, { kind: 'approval' }>;
    const scoped = { ...plain, item: { ...plain.item, scope_ok: true } } as Card;
    const danger = demoCard('confirm-danger') as Extract<Card, { kind: 'approval' }>;
    const b = mountBubble();
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    await b.cards([scoped]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getAllByRole('button').map((x) => x.textContent).slice(-3)).toEqual(['拒绝', '本对话都允许', '批准']);
    fireEvent.click(within(card).getByRole('button', { name: '本对话都允许' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]![1]).toMatchObject({ verdict: 'allow_session' });
    await b.cards([plain]);
    expect(within(screen.getByRole('alertdialog', { name: /^待批准：/ })).queryByRole('button', { name: '本对话都允许' })).toBeNull();
    await b.cards([{ ...danger, item: { ...danger.item, scope_ok: true } } as Card]);
    expect(within(screen.getByRole('alertdialog', { name: /^待批准：/ })).queryByRole('button', { name: '本对话都允许' })).toBeNull();
  });

  it('counts the time left down by itself between the host’s pushes', async () => {
    vi.useFakeTimers();
    try {
      const plain = demoCard('confirm');
      const b = mountBubble();
      await b.cards([plain]);
      const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
      expect(card.textContent).toContain('剩余 48 秒');
      flush(() => void vi.advanceTimersByTime(3000));
      expect(card.textContent).toContain('剩余 45 秒');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a dangerous approval wears the red tape; a plain one does not', async () => {
    const danger = demoCard('confirm-danger');
    const plain = demoCard('confirm');
    const b = mountBubble();
    await b.cards([danger]);
    expect(screen.getByRole('alertdialog', { name: /^待批准：/ }).hasAttribute('data-danger')).toBe(true);
    await b.cards([plain]);
    expect(screen.getByRole('alertdialog', { name: /^待批准：/ }).hasAttribute('data-danger')).toBe(false);
  });
});

describe('the bubble approval card docked under the menu bar', () => {
  it('keeps its panel size while her streaming line runs in the subtitle above it', async () => {
    const approval = demoCard('confirm');
    const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = bridge;
    window.location.hash = '#/bubble';
    let cards: ((p: StackPayload) => void) | null = null;
    let anchor: ((a: DesktopAnchor) => void) | null = null;
    const feed = new Set<(e: StreamEvent) => void>();
    vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => ((cards = cb), () => {}));
    vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => ((anchor = cb), () => {}));
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
    render(<BubbleRoot />);
    const docked: DesktopAnchor = { panel: 'bubble', state: 'docked', side: 'menubar', docked: 'hidden', far: false, toHead: null, room: { width: 1440, height: 860 } };
    await flush(async () => anchor?.(docked));
    await flush(async () => cards?.({ now: Date.now(), cards: [approval], history: [] }));
    const root = document.querySelector<HTMLElement>('[data-surface-root="bubble"]')!;
    const size = () => [root.style.width, root.style.height];
    const before = size();
    expect(before).toEqual(['352px', '338px']);
    const line = (text: string) => JSON.stringify({ line_id: 'l1', text_delta: text, final: false, cancelled: false, error: null, lane: 'character', reason: null });
    await flush(async () => feed.forEach((cb) => cb({ event: 'line', id: 'x', data: line('我先看一下这条命令要动哪些文件，') })));
    expect(screen.getByRole('alertdialog', { name: /^待批准：/ })).toBeTruthy();
    expect(size()).toEqual(before);
  });
});

describe('the bubble approval card: a dangerous 批准', () => {
  const allowButton = () => within(screen.getByRole('alertdialog', { name: /^待批准：/ })).getByRole('button', { name: /批准$/ });

  it('takes two clicks: the first turns it into 确认批准, only the second decides with { confirmed: true }', async () => {
    const danger = demoCard('confirm-danger');
    const b = mountBubble();
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    await b.cards([danger]);
    fireEvent.click(allowButton());
    expect(decide).not.toHaveBeenCalled();
    expect(allowButton().textContent).toContain('确认批准');
    fireEvent.click(allowButton());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]![2]).toEqual({ confirmed: true });
  });

  it('a declined native confirm shows on the card, which keeps its buttons', async () => {
    const plain = demoCard('confirm');
    const b = mountBubble();
    vi.spyOn(b.bridge.stack, 'decide').mockRejectedValue(Object.assign(new Error('declined: native confirmation'), { code: 'declined' }));
    await b.cards([plain]);
    await flush(async () => fireEvent.click(allowButton()));
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getByRole('alert').textContent).toBe(DECLINED_TOAST);
    expect(within(card).getByRole('button', { name: '拒绝' })).toBeTruthy();
    expect(allowButton()).toBeTruthy();
  });

  it('keeps 确认批准 for 3.5 s and shows the seconds left of it on the button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      expect(CONFIRM_MS).toBe(3500);
      const danger = demoCard('confirm-danger');
      const b = mountBubble();
      const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
      await b.cards([danger]);
      fireEvent.click(allowButton());
      expect(allowButton().textContent).toBe('确认批准（4 秒）');
      flush(() => void vi.advanceTimersByTime(1000));
      expect(allowButton().textContent).toBe('确认批准（3 秒）');
      flush(() => void vi.advanceTimersByTime(CONFIRM_MS - 1100));
      expect(allowButton().textContent).toBe('确认批准（1 秒）');
      fireEvent.click(allowButton());
      expect(decide).toHaveBeenCalledTimes(1);
      expect(decide.mock.calls[0]![2]).toEqual({ confirmed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts over after CONFIRM_MS, and a plain one decides on one click without confirmed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const danger = demoCard('confirm-danger');
      const plain = { ...demoCard('confirm'), id: 'bubble-a2' } as Card;
      const b = mountBubble();
      const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
      await b.cards([danger]);
      fireEvent.click(allowButton());
      flush(() => void vi.advanceTimersByTime(CONFIRM_MS + 1));
      expect(allowButton().textContent).not.toContain('确认');
      fireEvent.click(allowButton());
      expect(decide).not.toHaveBeenCalled();
      await b.cards([plain]);
      fireEvent.click(allowButton());
      expect(decide).toHaveBeenCalledTimes(1);
      expect(decide.mock.calls[0]).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
