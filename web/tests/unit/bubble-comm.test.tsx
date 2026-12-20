import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopCommand, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// 通讯窗 (快速输入 in the bubble panel): one panel size while open, a sent line stays in its log with her answers, three
// rounds at most, nothing else pops up while it is open, and it closes itself after 30 s with nothing going on.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  stubMatchMedia();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
});

const SAMPLED = 1_800_000_000;
/** The fake shell's current character. */
const NAME = '祀';

/** A `Bash` approval fetched just now, waiting on the user. */
function approvalCard(): StackPayload['cards'][number] {
  const now = Date.now();
  return {
    id: 'a1', kind: 'approval', at: now, session: 'terminal', task_id: null,
    item: {
      id: 'a1', kind: 'approval', task_id: null, title: '运行命令', source: 'Codex', since: now, generation: 1, approval_kind: 'tool', agent: 'codex',
      display_session: 's1', session_id: 's1', tool: 'Bash', cmd: 'swift build', cwd: '~/x', dangerous: false, options: ['allow', 'deny'],
      session_scope: null, dispatch: null, status: 'pending', window_s: 55, seconds_left: 48, fetched_at: now,
    },
  };
}

/** BubbleRoot on the fake bridge, with cards, `/feed` and commands pushed by the test. */
function mountBubble() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  const commands = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation(() => () => {});
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    feed.add(cb);
    return () => feed.delete(cb);
  });
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    commands.add(cb);
    return () => commands.delete(cb);
  });
  render(<BubbleRoot />);
  const event = (event: string, data: Record<string, unknown>) =>
    flush(async () => feed.forEach((cb) => cb({ event, id: String(data.line_id), data: JSON.stringify(data) })));
  return {
    bridge,
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: SAMPLED * 1000, cards: list, history: [] })),
    open: () => flush(async () => commands.forEach((cb) => cb({ kind: 'open', mode: 'input' }))),
    line: (id: string, text: string, final = false) =>
      event('line', { line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason: null }),
    accepted: (id: string, extra: Record<string, unknown> = {}) =>
      event('turn_accepted', { line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false, ...extra }),
  };
}

const comm = () => screen.queryByRole('dialog', { name: NAME });
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

describe('the 通讯窗', () => {
  it('draws neither an approval nor a reminder while it is open; once closed they show', async () => {
    const approval = approvalCard();
    const reminder = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1' } as const;
    const b = mountBubble();
    await b.open();
    await b.cards([approval, reminder]);
    expect(comm()).not.toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText('c1 组会')).toBeNull();
    fireEvent.keyDown(within(comm()!).getByRole('textbox'), { key: 'Escape' });
    expect(comm()).toBeNull();
    screen.getByRole('alertdialog', { name: /^待批准：/ });
    await b.cards([reminder]);
    screen.getByText('c1 组会');
  });

  it('closes itself 30 s after her last line ended, unless hovered or something is typed', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const releaseKey = vi.spyOn(b.bridge.window, 'releaseKey');
    await b.open();
    await b.line('l1', '好的。', true);
    await run(29_000);
    expect(comm()).not.toBeNull();
    await run(1_500);
    expect(comm()).toBeNull();
    expect(releaseKey).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-bubble]')).toBeNull();

    await b.open();
    await b.line('l2', '还在。', true);
    fireEvent.mouseEnter(comm()!);
    await run(31_000);
    expect(comm()).not.toBeNull();
    fireEvent.mouseLeave(comm()!);
    fireEvent.change(within(comm()!).getByRole('textbox'), { target: { value: '等一下' } });
    await run(31_000);
    expect(comm()).not.toBeNull();
  });

  it('names the plug-in and what it read above her answer to one of its actions, and nothing above a plain line', async () => {
    const b = mountBubble();
    await b.open();
    await b.accepted('l1', { plugin: 'alice.screenshot-translate.translate' });
    await b.line('l1', '第 3 章 初始设置。', true);
    await b.accepted('l2');
    await b.line('l2', '好的。', true);
    const mark = await within(comm()!).findByText('截图翻译 · 那一屏');
    expect(mark.compareDocumentPosition(within(comm()!).getByText('第 3 章 初始设置。')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(comm()!).getAllByText(/那一屏/)).toHaveLength(1);
  });
});
