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
const NAME = '示例乙';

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
    accepted: (id: string) => event('turn_accepted', { line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false }),
  };
}

const comm = () => screen.queryByRole('dialog', { name: NAME });
const log = () => document.querySelector<HTMLElement>('[data-comm-log]')!;
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

/** Types `text` into the open 通讯窗 and sends it. */
async function say(text: string) {
  const box = within(comm()!).getByRole('textbox');
  fireEvent.change(box, { target: { value: text } });
  await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
  await run(10);
}

describe('the 通讯窗', () => {
  it('keeps one 452 x 452 panel from its opening through her thinking, streaming and finished answer', async () => {
    vi.useFakeTimers();
    const observed = new Set<ResizeObserverCallback>();
    vi.stubGlobal('ResizeObserver', class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe() { observed.add(this.cb); }
      unobserve() {}
      disconnect() { observed.delete(this.cb); }
    });
    // jsdom lays nothing out: a box with a set size has it, any other is as big as its text at 15 px on 320 px rows.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const n = (this.textContent ?? '').length;
      return DOMRect.fromRect({ width: parseFloat(this.style.width) || Math.min(320, n * 15), height: parseFloat(this.style.height) || Math.ceil((n * 15) / 320) * 24 });
    });
    const relayout = () => flush(async () => observed.forEach((cb) => cb([], {} as ResizeObserver)));
    const b = mountBubble();
    const sizes = vi.spyOn(b.bridge.window, 'setContentSize');
    await b.open();
    await relayout();
    await say('构建为什么失败了？');
    await relayout();
    await b.accepted('u1');
    await relayout();
    for (const part of ['我看了你的终端，', '构建失败在第 42 行，', '补上分号再跑一次。'.repeat(20)]) {
      await b.line('u1', part);
      await relayout();
    }
    await b.line('u1', '', true);
    await relayout();
    expect(log().textContent).toContain('构建失败在第 42 行');
    expect(sizes.mock.calls.map(([s]) => s)).toEqual([{ width: 452, height: 452 }]);
  });

  it('stays open after a sent line, which shows in its log, with an empty box for the next one', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const releaseKey = vi.spyOn(b.bridge.window, 'releaseKey');
    await b.open();
    await say('把测试结果整理成三条');
    expect(comm()).not.toBeNull();
    expect(releaseKey).not.toHaveBeenCalled();
    expect(log().textContent).toContain('把测试结果整理成三条');
    expect((within(comm()!).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    await b.line('a1', '好，我整理成三条。', true);
    expect(log().textContent).toContain('好，我整理成三条。');
    expect(document.querySelector('[data-bubble]')).toBeNull();
  });

  it('keeps the last three rounds', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.open();
    for (let i = 0; i < 4; i++) {
      await say(`第${i}问`);
      await b.line(`a${i}`, `第${i}答`, true);
    }
    expect(log().children).toHaveLength(6);
    expect(log().textContent).not.toContain('第0问');
    expect(log().textContent).not.toContain('第0答');
    expect(log().textContent).toContain('第3答');
  });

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

  it('回复 opens it with the line answered in its log; once closed that line does not pop up again', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.desktop, 'action').mockResolvedValue();
    await b.line('q1', '要不要我帮你看看？', true);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '回复' })));
    expect(log().firstElementChild?.textContent).toContain('要不要我帮你看看？');
    fireEvent.click(within(comm()!).getByRole('button', { name: '关闭' }));
    expect(comm()).toBeNull();
    expect(document.querySelector('[data-bubble]')).toBeNull();
  });
});
