import { act as flush, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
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
/** The bubble's own demo approval, read before the bridge is installed. */
const APPROVAL = bubbleCards('confirm')!.cards[0]!;

const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1, backoff: null }, avatar: { state: 'running', pid: 2, backoff: null }, voice: 'on' }, computerUseActive: false, plugins: ['light_ai'], ...extra,
});

/** The bodies the bubble posted to agentd's `/desktop/inbox/unread`, one call each, read from a pass-through spy. */
const unreadCalls = (request: { mock: { calls: unknown[][] } }) => ({
  get mock() {
    return { calls: request.mock.calls.filter((c) => c[1] === '/desktop/inbox/unread').map((c) => [c[2]]) };
  },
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
  const unread = unreadCalls(vi.spyOn(bridge.agentd, 'request'));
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
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });

describe('对话气泡 off', () => {
  it('draws none of her lines or thoughts, and her own finished line goes unread at once', async () => {
    const b = mountBubble({ showBubble: false });
    await b.presence(presenceOf({ thought: THOUGHT }));
    expect(said(THOUGHT.text)).toBeNull();
    expect(b.unread.mock.calls).toContainEqual([{ kind: 'thought', id: 't1', text: THOUGHT.text }]);
    await b.line('d-pro', '要不要我帮你把报错整理一下？', false, OWN);
    expect(said('要不要我帮你把报错整理一下？')).toBeNull();
    expect(b.unread.mock.calls).toHaveLength(1);
    await b.line('d-pro', '', true, OWN);
    expect(said('要不要我帮你把报错整理一下？')).toBeNull();
    expect(b.unread.mock.calls.at(-1)).toEqual([{ kind: 'line', id: 'd-pro', text: '要不要我帮你把报错整理一下？' }]);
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
    expect(b.unread.mock.calls).toEqual([]);
  });
});
