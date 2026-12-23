import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopCommand, PointerState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// 通讯窗 (快速输入 in the bubble panel): nothing else pops up while it is open, it closes itself after 30 s with nothing going
// on, and her answers read whole in its log, under the plug-in that asked.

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
  const pointer = new Set<(p: PointerState) => void>();
  let last: PointerState | null = null;
  // The shell hands each new subscriber the last pointer it sent.
  vi.spyOn(bridge.window, 'onPointer').mockImplementation((cb) => {
    pointer.add(cb);
    if (last) cb(last);
    return () => void pointer.delete(cb);
  });
  render(<BubbleRoot />);
  const event = (event: string, data: Record<string, unknown>) =>
    flush(async () => feed.forEach((cb) => cb({ event, id: String(data.line_id), data: JSON.stringify(data) })));
  return {
    bridge,
    event,
    /** The shell's native pointer push. */
    pointer: (p: PointerState) =>
      flush(async () => {
        last = p;
        pointer.forEach((cb) => cb(p));
      }),
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: SAMPLED * 1000, cards: list, history: [] })),
    open: () => flush(async () => commands.forEach((cb) => cb({ kind: 'open', mode: 'input' }))),
    line: (id: string, text: string, final = false) =>
      event('line', { line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason: null }),
    /** `line` events that arrive within one render. */
    lines: (list: [id: string, text: string, final: boolean][]) =>
      flush(async () => {
        for (const [id, text, final] of list) {
          const data = JSON.stringify({ line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason: null });
          feed.forEach((cb) => cb({ event: 'line', id, data }));
        }
      }),
    accepted: (id: string, extra: Record<string, unknown> = {}) =>
      event('turn_accepted', { line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false, ...extra }),
  };
}

const comm = () => screen.queryByRole('dialog', { name: NAME });
const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

describe('the 通讯窗', () => {
  it('says why a file dropped on its input is not taken while 任务与定时 is off, as the chat does', async () => {
    const b = mountBubble();
    await b.open();
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    const drop = { dataTransfer: { files: [file], types: ['Files'] } };
    fireEvent.dragOver(within(comm()!).getByRole('textbox'), drop);
    fireEvent.drop(within(comm()!).getByRole('textbox'), drop);
    expect(within(comm()!).getByRole('status').textContent).toMatch(/无法附带文件$/);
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

  it('stays open while the user records, with the pointer away', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const action = vi.spyOn(b.bridge.desktop, 'action').mockResolvedValue(undefined);
    await b.open();
    // The draft an earlier test typed outlives its window.
    fireEvent.change(within(comm()!).getByRole('textbox'), { target: { value: '' } });
    await flush(async () => void fireEvent.click(within(comm()!).getByRole('button', { name: '语音输入' })));
    fireEvent.mouseLeave(comm()!);
    await run(31_000);
    expect(comm()).not.toBeNull();
    expect(action.mock.calls.filter((c) => c[0] === 'talk')).toEqual([['talk', 'start']]);
  });

  it('stays open while the native pointer rests on it, the panel not key', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.open();
    await b.line('l1', '好的。', true);
    fireEvent.change(within(comm()!).getByRole('textbox'), { target: { value: '' } });
    await b.pointer({ inside: true, x: 0, y: 0 });
    await run(31_000);
    expect(comm()).not.toBeNull();
  });

  it('stays open when it opens under a native pointer already resting there', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.pointer({ inside: true, x: 0, y: 0 });
    await b.open();
    await b.line('l1', '好的。', true);
    fireEvent.change(within(comm()!).getByRole('textbox'), { target: { value: '' } });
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

  it('her answer still coming when the 通讯窗 closes reads whole when it opens again', async () => {
    const b = mountBubble();
    await b.open();
    await b.accepted('l1');
    await b.line('l1', '第一段，');
    fireEvent.keyDown(within(comm()!).getByRole('textbox'), { key: 'Escape' });
    await b.line('l1', '第二段。', true);
    await b.open();
    within(comm()!).getByText('第一段，第二段。');
  });

  it('her answer that ended over her head after the 通讯窗 closed reads whole in it later', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.open();
    await b.accepted('l1');
    await b.line('l1', '第一段，');
    fireEvent.keyDown(within(comm()!).getByRole('textbox'), { key: 'Escape' });
    await b.line('l1', '第二段。', true);
    await run(60_000);
    await run(1_000);
    expect(document.querySelector('[data-bubble]')).toBeNull();
    await b.open();
    within(comm()!).getByText('第一段，第二段。');
  });

  it('her lines of a conversation the user deletes leave its log', async () => {
    const b = mountBubble();
    await b.open();
    await b.event('line', { line_id: 'l1', text_delta: '旧话题的答案。', final: true, lane: 'character', conversation_id: 'c1' });
    await b.event('line', { line_id: 'l2', text_delta: '别的话题。', final: true, lane: 'character', conversation_id: 'c2' });
    within(comm()!).getByText('旧话题的答案。');
    await b.event('conversation', { action: 'deleted', conversation_id: 'c1' });
    expect(within(comm()!).queryByText('旧话题的答案。')).toBeNull();
    within(comm()!).getByText('别的话题。');
  });

  /** agentd ends her line on `/turn/cancel`; the fake bridge answers everything else. */
  const stopping = (bridge: AgenticComplexBridge) => {
    const agentd = bridge.agentd.request.bind(bridge.agentd);
    return vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/turn/cancel' ? Promise.resolve({ status: 202, body: { generation: 2, cancelled: { line: true, speech: false, observation: false } } }) : agentd(method, path, body));
  };

  it('offers 停止 while her answer is coming; it cancels her turn, and her cut answer no longer shows as coming', async () => {
    const b = mountBubble();
    const request = stopping(b.bridge);
    await b.open();
    await b.accepted('l1');
    await flush(async () => fireEvent.click(within(comm()!).getByRole('button', { name: '停止' })));
    expect(request.mock.calls.filter((c) => c[1] === '/turn/cancel')).toEqual([['POST', '/turn/cancel', { reason: 'client_cancel', line_id: 'l1' }]]);
    within(comm()!).getByText('已停止');
    await b.event('line', { line_id: 'l1', text_delta: '', final: true, cancelled: true, error: null, lane: 'character', reason: null });
    expect(within(comm()!).queryByRole('button', { name: '停止' })).toBeNull();
    within(comm()!).getByText('已打断');
    expect(comm()!.querySelector('[data-phase="thinking"]')).toBeNull();
  });

  it('结束 while her answer is still coming stops it', async () => {
    const b = mountBubble();
    const request = stopping(b.bridge);
    await b.open();
    await b.accepted('l1');
    await b.line('l1', '我先想想，');
    await flush(async () => fireEvent.click(within(comm()!).getByRole('button', { name: '结束' })));
    expect(comm()).toBeNull();
    expect(request.mock.calls.filter((c) => c[1] === '/turn/cancel')).toEqual([['POST', '/turn/cancel', { reason: 'client_cancel', line_id: 'l1' }]]);
  });

  it('her line cut by 停止 leaves the log with its conversation when the user deletes that', async () => {
    const b = mountBubble();
    stopping(b.bridge);
    await b.open();
    await b.accepted('l1', { conversation_id: 'c1' });
    await b.event('line', { line_id: 'l1', text_delta: '旧话题在说', final: false, cancelled: false, error: null, lane: 'character', reason: null, conversation_id: 'c1' });
    await flush(async () => fireEvent.click(within(comm()!).getByRole('button', { name: '停止' })));
    await b.event('conversation', { action: 'deleted', conversation_id: 'c1' });
    expect(within(comm()!).queryByText('旧话题在说')).toBeNull();
  });

  it('her line that only waits for the user’s approval is not shown as cut', async () => {
    const b = mountBubble();
    await b.open();
    await b.accepted('l1');
    await b.event('agent_run', { line_id: 'l1', run_id: 'l1', phase: 'waiting_user', work_kind: 'foreground' });
    expect(within(comm()!).queryByText('已打断')).toBeNull();
  });

  it('her line that ends in the same render as her next one is whole in the log, above it', async () => {
    const b = mountBubble();
    await b.open();
    await b.line('l1', '前半，');
    await b.lines([['l1', '后半。', true], ['l2', '新的一句。', false]]);
    const first = within(comm()!).getByText('前半，后半。');
    expect(first.compareDocumentPosition(within(comm()!).getByText('新的一句。')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('the talk float', () => {
  it('drops her lines of a conversation the user deletes', async () => {
    const b = mountBubble();
    const say = (id: string, text: string, final: boolean, conversation: string) =>
      b.event('line', { line_id: id, text_delta: text, final, lane: 'character', conversation_id: conversation });
    await say('l1', '旧话题第一句。', true, 'c1');
    await say('l2', '旧话题第二句。', true, 'c1');
    await say('l3', '新话题在说', false, 'c2');
    const talk = () => document.querySelector<HTMLElement>('[data-talk]');
    within(talk()!).getByText('旧话题第二句。');
    await b.event('conversation', { action: 'deleted', conversation_id: 'c1' });
    expect(screen.queryByText('旧话题第一句。')).toBeNull();
    expect(screen.queryByText('旧话题第二句。')).toBeNull();
    screen.getByText('新话题在说');
  });

  it('shows none of a conversation the user ended when her next line comes', async () => {
    const b = mountBubble();
    await b.open();
    await b.line('l1', '第一句回答。', true);
    await b.line('l2', '第二句回答。', true);
    fireEvent.click(within(comm()!).getByRole('button', { name: '结束' }));
    expect(comm()).toBeNull();
    await b.line('l3', '新的一句。', true);
    expect(screen.queryByText('第一句回答。')).toBeNull();
    expect(screen.queryByText('第二句回答。')).toBeNull();
    screen.getByText('新的一句。');
  });
});
