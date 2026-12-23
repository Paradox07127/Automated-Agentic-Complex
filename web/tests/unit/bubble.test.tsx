import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, DesktopAnchor, DesktopCommand, AgenticComplexBridge, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { navRoute } from '../../src/shell/nav';
import { DEFAULT_PLUGINS, setRunningPlugins } from '../../src/shell/plugins';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { bubbleCards } from '../../src/surfaces/desktop/bubble/demo';
import { lingerMs, type Bar } from '../../src/surfaces/desktop/comm/commReducer';
import { Subtitle } from '../../src/surfaces/desktop/comm/Subtitle';
import { Thought } from '../../src/surfaces/desktop/bubble/Thought';
import { unreadCalls } from './bubbleHarness';
import { stubMatchMedia } from './mediaStub';

// The bubble beside her head (`#/bubble`): thought, her line, a due reminder, and 快速输入 under it, opened by a
// command or by a drop; each goes after its time. Which states draw no card is in status-chip.test.tsx.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
  setRunningPlugins(DEFAULT_PLUGINS);
});

/** The bubble with the personal agent running: a drop of files gets agentd's scope. */
const AGENT = '#/bubble?plugins=light_ai,personal_agent';
/** 问角色… on the drop's 拖给角色 card. */
const askHer = () => flush(async () => fireEvent.click(within(screen.getByRole('dialog', { name: '拖给角色' })).getByRole('button', { name: '问角色…' })));

const SAMPLED = 1_800_000_000;
const THOUGHT = { id: 't1', text: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看', reason: 'error', at: SAMPLED, session_id: null };
const RUNNING = { state: 'running_tool', run_id: 'r1', since: SAMPLED - 4 * 60 - 5, doing: '在跑 swift test', intention: '我在跑测试。', activity: '执行工具' };

/** BubbleRoot on the fake bridge, with presence, cards, `/feed` and commands pushed by the test; `opening` goes to the first
 *  `/feed` subscriber alone, as the shell replays what woke the bubble. */
function mountBubble(hash = '#/bubble', opening: StreamEvent[] = []) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = hash;
  let presence: ((raw: unknown) => void) | null = null;
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  const commands = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => {
    presence = cb;
    return () => {};
  });
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    feed.add(cb);
    for (const e of opening.splice(0)) cb(e);
    return () => feed.delete(cb);
  });
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    commands.add(cb);
    return () => commands.delete(cb);
  });
  render(<BubbleRoot />);
  return {
    bridge,
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: SAMPLED * 1000, cards: list, history: [] })),
    command: (c: DesktopCommand) => flush(async () => commands.forEach((cb) => cb(c))),
    /** One `/feed` event, outside `act`: several in one `act` arrive as one batch. */
    feed: (e: StreamEvent) => feed.forEach((cb) => cb(e)),
    line: (id: string, text: string, final = false, reason: unknown = null) =>
      flush(async () => {
        const data = JSON.stringify({ line_id: id, text_delta: text, final, cancelled: false, error: null, lane: 'character', reason });
        feed.forEach((cb) => cb({ event: 'line', id, data }));
      }),
    accepted: (id: string) =>
      flush(async () => {
        const data = JSON.stringify({ line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false });
        feed.forEach((cb) => cb({ event: 'turn_accepted', id, data }));
      }),
    /** Any `/feed` event; a `line` gets the fields `line` leaves at their defaults. */
    send: (event: string, data: Record<string, unknown> = {}) =>
      flush(async () => {
        const full = event === 'line' ? { text_delta: '', final: false, cancelled: false, error: null, lane: 'character', reason: null, ...data } : data;
        feed.forEach((cb) => cb({ event, id: String(full.line_id ?? event), data: JSON.stringify(full) }));
      }),
    /** Re-renders the bubble docked while she is hidden, so her lines show in the subtitle bar; the returned call puts it
     *  back beside her head. */
    dock: () => {
      let anchor: ((a: DesktopAnchor) => void) | null = null;
      vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => {
        anchor = cb;
        cb({ panel: 'bubble', state: 'docked', side: 'menubar', docked: 'hidden', far: false, toHead: null, room: { width: 400, height: 200 } });
        return () => {};
      });
      cleanup();
      render(<BubbleRoot />);
      return () => flush(async () => anchor?.({ panel: 'bubble', state: 'settled', side: 'right', docked: null, far: false, toHead: null, room: { width: 400, height: 200 } }));
    },
  };
}

/** The text where it is shown, not in the last card kept fading for a moment after it went (`inert`). */
const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
/** The longest the talk float stays (BubbleRoot's MAX_TALK_MS), and a little more. */
const TALK_GONE_MS = 20_100;

const presenceOf = (extra: Record<string, unknown> = {}) => ({ sampled_at: SAMPLED, proactive_speech: true, thought: THOUGHT, role: RUNNING, ...extra });

describe('the bubble', () => {
  it('sends a typed reply once from the visible send button', async () => {
    const b = mountBubble();
    const say = vi.spyOn(b.bridge.desktop, 'say');
    await b.command({ kind: 'open', mode: 'input' });
    const dialog = screen.getByRole('dialog', { name: '快速输入' });
    const box = within(dialog).getByRole('textbox');
    const send = within(dialog).getByRole('button', { name: /发送消息/ });
    expect(send.getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(box, { target: { value: '把测试结果整理成三条' } });
    await flush(async () => {
      fireEvent.click(send);
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    expect(say).toHaveBeenCalledTimes(1);
    expect(say).toHaveBeenCalledWith({ text: '把测试结果整理成三条', attachWindow: false, surface: 'quick_input' });
  });

  it('shows the line that woke it, whose events came before the page was up', async () => {
    const data = JSON.stringify({ line_id: 'w1', text_delta: '测试过了。', final: true, cancelled: false, error: null, lane: 'character', reason: null });
    mountBubble('#/bubble', [{ event: 'line', id: 'w1', data }]);
    await waitFor(() => expect(said('测试过了。')).not.toBeNull());
  });

  it('a thought shown once does not come back on a new page', async () => {
    vi.useFakeTimers();
    let b = mountBubble();
    await b.presence(presenceOf());
    screen.getByText(THOUGHT.text);
    await flush(async () => vi.advanceTimersByTime(lingerMs(THOUGHT.text) + 600));
    expect(said(THOUGHT.text)).toBeNull();
    cleanup();
    b = mountBubble();
    await b.presence(presenceOf({ sampled_at: SAMPLED + 10 }));
    expect(said(THOUGHT.text)).toBeNull();
    await b.presence(presenceOf({ thought: { ...THOUGHT, id: 't2', text: '报错换了一行。' } }));
    screen.getByText('报错换了一行。');
  });

  it('an open input command unfolds 快速输入 in the 通讯窗 in the thought’s place; esc folds it and hands the key back', async () => {
    const b = mountBubble();
    const releaseKey = vi.spyOn(b.bridge.window, 'releaseKey');
    await b.presence(presenceOf());
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
    await b.command({ kind: 'open', mode: 'input', prefill: '派发任务：' });
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.value).toBe('派发任务：');
    expect(document.querySelector('[data-comm]')).not.toBeNull();
    expect(said(THOUGHT.text)).toBeNull();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
    expect(releaseKey).toHaveBeenCalledTimes(1);
    screen.getByText(THOUGHT.text);
  });

  it('a drop card sends dropped links, text and unreadable file paths with the next message, and warns about unreadable file types', async () => {
    const b = mountBubble();
    const say = vi.spyOn(b.bridge.desktop, 'say');
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue(NO_SUPPORTED);
    vi.spyOn(b.bridge.desktop, 'action').mockImplementation(async (name, arg) => {
      if (name !== 'quickInput') return;
      if (arg) await b.command({ kind: 'scope', ...(JSON.parse(arg) as { scopeId: string; files: number }) });
      await b.command({ kind: 'open', mode: 'input' });
    });
    await b.presence(presenceOf());
    await b.cards([
      {
        id: 'drop-mixed',
        kind: 'notice',
        variant: 'drop',
        at: SAMPLED * 1000,
        title: '拖给角色 │ 3 项',
        truncated: false,
        items: [
          { kind: 'url', url: 'https://example.com/spec' },
          { kind: 'text', text: '周五前交报销单' },
          { kind: 'file', path: '/a/合同.pdf', name: '合同.pdf', handle: 'H:合同.pdf' },
        ],
      },
    ]);
    await flush(async () => {});
    const dialog = screen.getByRole('dialog', { name: '快速输入' });
    within(dialog).getByText('无法读取 .pdf 内容，将仅发送文件路径');
    const box = within(dialog).getByRole('textbox');
    fireEvent.change(box, { target: { value: '帮我看看这些' } });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledTimes(1);
    const sent = say.mock.calls[0]![0];
    expect(sent.text).toContain('帮我看看这些');
    expect(sent.text).toMatch(/拖/);
    expect(sent.text).toContain('https://example.com/spec');
    expect(sent.text).toContain('周五前交报销单');
    expect(sent.text).toContain('/a/合同.pdf');
  });

  it('cuts a long dropped text so the message stays within the 2000 characters /say takes', async () => {
    const b = mountBubble();
    const say = vi.spyOn(b.bridge.desktop, 'say');
    vi.spyOn(b.bridge.desktop, 'action').mockImplementation(async (name, arg) => {
      if (name !== 'quickInput') return;
      if (arg) await b.command({ kind: 'scope', ...(JSON.parse(arg) as { scopeId: string; files: number }) });
      await b.command({ kind: 'open', mode: 'input' });
    });
    await b.presence(presenceOf());
    await b.cards([
      { id: 'drop-long', kind: 'notice', variant: 'drop', at: SAMPLED * 1000, title: '拖给角色 │ 1 项', truncated: false,
        items: [{ kind: 'text', text: '长'.repeat(3000) }] },
    ]);
    await flush(async () => {});
    await askHer();
    const box = within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox');
    fireEvent.change(box, { target: { value: '请总结' } });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    const sent = say.mock.calls[0]![0];
    expect([...sent.text].length).toBeLessThanOrEqual(2000);
    expect(sent.text.startsWith('请总结')).toBe(true);
    expect(sent.text).toContain('长长长');
  });

  /** A drop of a pdf and a folder, whose name has no suffix. */
  const PDF_AND_FOLDER: StackPayload['cards'][number] = {
    id: 'drop-pdf',
    kind: 'notice',
    variant: 'drop',
    at: SAMPLED * 1000,
    title: '拖给角色 │ 2 项',
    truncated: false,
    items: [
      { kind: 'file', path: '/a/a.pdf', name: 'a.pdf', handle: 'H:a.pdf' },
      { kind: 'file', path: '/a/资料', name: '资料', handle: 'H:资料' },
    ],
  };
  const FOLDER_SCOPE = (unsupported: Array<{ path: string; reason: string }>): AgentdResponse<unknown> => ({
    status: 201,
    body: { scope_id: 's2', expires_at: SAMPLED + 86400, files: [], roots: [{ path: '/a/资料' }], unsupported },
  });

  it('shows a drop-open failure even with no reminder, and clears it on a later drop', async () => {
    const b = mountBubble(AGENT);
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue(FOLDER_SCOPE([{ path: '/a/a.pdf', reason: 'unsupported_type' }]));
    const action = vi.spyOn(b.bridge.desktop, 'action')
      .mockRejectedValueOnce(Object.assign(new Error('failed: 窗口不可用'), { detail: '窗口不可用' }))
      .mockResolvedValueOnce(undefined);
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    await b.cards([PDF_AND_FOLDER]);
    await flush(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getByRole('alert').textContent).toBe('无法打开快速输入：窗口不可用');
    expect(collapse).not.toHaveBeenCalled();
    await b.cards([{ ...PDF_AND_FOLDER, id: 'drop-retry', at: PDF_AND_FOLDER.at + 1 }]);
    await flush(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(collapse).toHaveBeenCalledWith('drop-retry');
  });

  /** The bubble with a drop of `card`, agentd answering `POST /agent/scopes` with `scope`, and native opening 快速输入 for it
   *  at once, or on 问角色… (`ask`) for a drop with a card. */
  async function dropped(card: StackPayload['cards'][number], scope: AgentdResponse<unknown>, ask = false) {
    const b = mountBubble(AGENT);
    const say = vi.spyOn(b.bridge.desktop, 'say');
    const request = vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (method, path) => (`${method} ${path}` === 'POST /agent/scopes' ? scope : { status: 404, body: null }));
    const action = vi.spyOn(b.bridge.desktop, 'action').mockImplementation(async (name, arg) => {
      if (name !== 'quickInput') return;
      if (arg) await b.command({ kind: 'scope', ...(JSON.parse(arg) as { scopeId: string; files: number }) });
      await b.command({ kind: 'open', mode: 'input' });
    });
    await b.presence(presenceOf());
    await b.cards([card]);
    await flush(async () => {});
    if (ask) await askHer();
    const box = within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox');
    const send = async (text: string) => {
      fireEvent.change(box, { target: { value: text } });
      await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
      return say.mock.calls[0]![0];
    };
    return { request, action, send };
  }

  it('a scope over a folder counts it, and only the paths agentd cannot read go into the message', async () => {
    const { action, send } = await dropped(PDF_AND_FOLDER, FOLDER_SCOPE([{ path: '/a/a.pdf', reason: 'unsupported_type' }]));
    expect(action).toHaveBeenCalledWith('quickInput', JSON.stringify({ scopeId: 's2', files: 1 }));
    const sent = await send('看一下');
    expect(sent.text).toContain('文件路径：/a/a.pdf');
    expect(sent.text).not.toContain('/a/资料');
    expect(sent.scopeId).toBe('s2');
  });
});

const NO_SUPPORTED: AgentdResponse<unknown> = { status: 400, body: { error: 'no_supported_files' }, error: { code: 'no_supported_files' } };

describe('the bubble’s thought and acts', () => {
  it('shows the thought while presence carries one, and none once it is gone or proactive speech is off', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    screen.getByText(THOUGHT.text);
    await b.presence(presenceOf({ thought: null }));
    expect(said(THOUGHT.text)).toBeNull();
    await b.presence(presenceOf({ proactive_speech: false }));
    expect(said(THOUGHT.text)).toBeNull();
    expect(said('想法需要打开「主动发言」')).toBeNull();
  });

  it('回复 on a thought sends it as the thought it answers', async () => {
    const b = mountBubble();
    const say = vi.spyOn(b.bridge.desktop, 'say');
    vi.spyOn(b.bridge.desktop, 'action').mockResolvedValue();
    await b.presence(presenceOf());
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '回复' })));
    const box = within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox');
    fireEvent.change(box, { target: { value: '是同一个' } });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith({
      text: '是同一个',
      attachWindow: false,
      surface: 'bubble_reply',
      replyTo: { kind: 'thought', id: 't1' },
    });
  });

  it('关闭 closes her line now, without muting its kind', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    await b.presence(presenceOf());
    await b.line('c1', '我先去看看日志。', true);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(said('我先去看看日志。')).toBeNull();
    // The thought her line replaced has had its one showing.
    expect(said(THOUGHT.text)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('少说点 posts /feedback less once and shows it was sent, until the next thought', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    await b.presence(presenceOf());
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '减少此类提示' })));
    expect(request.mock.calls).toEqual([['POST', '/feedback', { line_id: 't1', value: 'less' }]]);
    const sent = screen.getByRole('button', { name: '减少此类提示（已发送）' });
    expect(sent.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '有帮助' }).hasAttribute('disabled')).toBe(true);
    await b.presence(presenceOf({ thought: { ...THOUGHT, id: 't2', text: '窗口里的报错换了一条。' } }));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '有帮助' })));
    expect(request.mock.calls.at(-1)).toEqual(['POST', '/feedback', { line_id: 't2', value: 'useful' }]);
    screen.getByRole('button', { name: '有帮助（已发送）' });
  });

  it('a refused 有用 is not shown as sent', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 404, body: null });
    await b.presence(presenceOf());
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '有帮助' })));
    expect(screen.getByRole('button', { name: '有帮助' }).hasAttribute('disabled')).toBe(false);
    screen.getByText(/^反馈没有发出去（.+），可以再点一次。$/);
  });

  it('a second vote before agentd answers the first is not sent, and the first stays pressed', async () => {
    const b = mountBubble();
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    const request = vi.spyOn(b.bridge.agentd, 'request').mockImplementation(() => new Promise((r) => (answer = r)));
    await b.presence(presenceOf());
    fireEvent.click(screen.getByRole('button', { name: '有帮助' }));
    fireEvent.click(screen.getByRole('button', { name: '减少此类提示' }));
    await flush(async () => answer({ status: 200, body: {} }));
    expect(request.mock.calls.filter(([, path]) => path === '/feedback')).toEqual([['POST', '/feedback', { line_id: 't1', value: 'useful' }]]);
    screen.getByRole('button', { name: '有帮助（已发送）' });
  });

  it('while she is hidden, a 停止 or a vote that failed says so under the subtitle bar', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      path === '/turn/cancel' || path === '/feedback' ? { status: 0, body: null, error: { code: 'offline' } }
        : { status: 200, body: path === '/stack?watched=1' ? { cards: [], history: [], pending_count: 0, notes: [], now: 0 } : {} });
    b.dock();
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：/);
    await b.line('u1', '', true);
    await b.line('d-2', '要不要我帮你把报错整理一下？', true, { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟', dwell_min: 12 });
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '有帮助' })));
    screen.getByText(/^反馈没有发出去（/);
  });

  it('a 停止 agentd could not carry out in time says so and asks for another try', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      path === '/turn/cancel' ? { status: 409, body: null, error: { code: 'not_stopped' } } : { status: 200, body: {} });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：.*再点一次「停止」/);
    expect(screen.getByRole('alert').textContent).not.toMatch(/请求参数无效/);
  });

  it('a 停止 agentd accepted without ending her line says her reply goes on and what to do', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      path === '/turn/cancel' ? { status: 202, body: { generation: 2, cancelled: { line: false, speech: false, observation: false } } } : { status: 200, body: {} });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.getByRole('alert').textContent).toBe('未能停止这条回复：后台服务没有结束它，仍在继续生成。请等它说完，或在「对话」页该话题的菜单里选择「停止」。');
  });

  it('a 停止 repeated while an earlier one waits, or after it was not carried out in time, does not say her reply goes on', async () => {
    const b = mountBubble();
    // agentd answers a repeated stop on a line an earlier stop already cut with cancelled.line false.
    const repeated = { status: 202, body: { generation: 2, cancelled: { line: false, speech: false, observation: false } } };
    let first: ((res: AgentdResponse<unknown>) => void) | null = null;
    const stops: unknown[] = [];
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation((_method, path, body) => {
      if (path !== '/turn/cancel') return Promise.resolve({ status: 200, body: {} });
      stops.push(body);
      return stops.length === 1 ? new Promise((resolve) => { first = resolve; }) : Promise.resolve(repeated);
    });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.queryByRole('alert')).toBeNull();
    await flush(async () => first?.({ status: 409, body: null, error: { code: 'not_stopped' } }));
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：.*再点一次「停止」/);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stops).toHaveLength(3);
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：.*再点一次「停止」/);
  });

  it('a 停止 that settled counts no more: a later one agentd answers without ending her line says her reply goes on', async () => {
    const b = mountBubble();
    const answers = [true, false].map((line) => ({ status: 202, body: { generation: 2, cancelled: { line, speech: false, observation: false } } }));
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) => (path === '/turn/cancel' ? answers.shift()! : { status: 200, body: {} }));
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.queryByRole('alert')).toBeNull();
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止这条回复：/);
  });

  it('a repeat that settles before the 停止 still in flight leaves that one counted: a third 停止 is a repeat too', async () => {
    const b = mountBubble();
    const repeated = { status: 202, body: { generation: 2, cancelled: { line: false, speech: false, observation: false } } };
    let stops = 0;
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation((_method, path) => {
      if (path !== '/turn/cancel') return Promise.resolve({ status: 200, body: {} });
      stops += 1;
      return stops === 1 ? new Promise<never>(() => {}) : Promise.resolve(repeated);
    });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    for (let i = 0; i < 3; i += 1) await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stops).toBe(3);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('while she is hidden, her finished line in the subtitle bar still runs out when a due reminder comes', async () => {
    vi.useFakeTimers();
    const LINE = '我先去看看日志。';
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      ({ status: 200, body: path === '/stack?watched=1' ? { cards: [], history: [], pending_count: 0, notes: [], now: 0 } : {} }));
    b.dock();
    await b.line('c1', LINE, true);
    await b.cards([{ id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1', commitment_revisions: { c1: 2 } }]);
    expect(document.querySelector('[data-subtitle]')?.textContent).toContain(LINE);
    await flush(async () => vi.advanceTimersByTime(lingerMs(LINE) + 100));
    expect(document.querySelector('[data-subtitle]')).toBeNull();
  });

  it('while she is hidden an accepted turn shows 在想 in the subtitle bar, then her line there', async () => {
    const b = mountBubble();
    b.dock();
    await b.accepted('u1');
    const bar = document.querySelector<HTMLElement>('[data-subtitle]')!;
    expect(bar.textContent).toContain('思考中');
    await b.line('u1', '我看看。');
    expect(bar.isConnected && document.querySelector('[data-subtitle]')!.textContent).toContain('我看看。');
    expect(document.querySelector('[data-subtitle]')!.textContent).not.toContain('思考中');
  });

  it('a due reminder offers 关闭 but no 更多操作; 关闭 completes every commitment on the card and puts it away', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    await b.presence(presenceOf());
    const merged = { id: 'announce-7', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: '两条到点', commitment_id: 'a', commitment_revisions: { a: 2, b: 4 } };
    await b.cards([merged as StackPayload['cards'][number]]);
    screen.getByText('两条到点');
    expect(screen.queryByRole('button', { name: '更多操作' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(collapse).toHaveBeenCalledWith('announce-7'));
    expect(request).toHaveBeenCalledWith('POST', '/commitments/a/complete', undefined, undefined);
    expect(request).toHaveBeenCalledWith('POST', '/commitments/b/complete', undefined, undefined);
  });

  it('a due reminder drawn in the bubble posts no seen; 关闭 posts /commitments/<id>/seen for every commitment of a merged reminder_due', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    const seen = () => request.mock.calls.filter(([, path]) => String(path).endsWith('/seen'));
    await b.presence(presenceOf());
    const merged = { id: 'announce-7', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000 + 1, title: '两条到点', commitment_id: 'a', commitment_revisions: { a: 2, b: 4 } };
    await b.cards([merged as StackPayload['cards'][number]]);
    screen.getByText('两条到点');
    expect(seen()).toHaveLength(0);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(seen()).toEqual([['POST', '/commitments/a/seen', { revision: 2 }, undefined], ['POST', '/commitments/b/seen', { revision: 4 }, undefined]]);
  });

  it('a due reminder that repeats can be put off 15 minutes, every commitment of its card with it; one that does not repeat has no such key', async () => {
    const b = mountBubble();
    const again = SAMPLED + 900;
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { commitment: { due_at: again } } });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    const card = { id: 'announce-7', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000 + 1, title: '两条到点', commitment_revisions: { a: 2, b: 4 } } as const;
    await b.presence(presenceOf());
    await b.cards([{ ...card, repeats: false }]);
    screen.getByText('两条到点');
    expect(screen.queryByRole('button', { name: '15 分钟后再提醒' })).toBeNull();
    await b.cards([{ ...card, repeats: true }]);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '15 分钟后再提醒' })));
    const sent = request.mock.calls.filter(([method]) => method === 'POST').map(([, path, body]) => [path, body]);
    expect(sent).toEqual([['/commitments/a/snooze', { minutes: 15 }], ['/commitments/b/snooze', { minutes: 15 }]]);
    expect(collapse).toHaveBeenCalledWith('announce-7');
    screen.getByText(`已延后 15 分钟 │ ${formatClock(again * 1000)} 再提醒`);
  });

  it('a due reminder that could not be put off stays and says why', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 503, body: { error: 'shutting_down' } });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    await b.presence(presenceOf());
    await b.cards([{ id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: '喝水', commitment_id: 'c1', commitment_revisions: { c1: 2 }, repeats: true }]);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '15 分钟后再提醒' })));
    expect(collapse).not.toHaveBeenCalled();
    screen.getByText('喝水');
    screen.getByText(/^未能延后提醒：/);
  });

  it('a due reminder over a voice hint stays until 关闭, a newer one first, and none comes back after it was closed', async () => {
    vi.useFakeTimers();
    const hint = { id: 'voice-base', kind: 'notice', variant: 'voice', at: SAMPLED * 1000, phase: 'download_ask', title: '要下载语音合成模型', text: '约 2.6 GB' } as const;
    const lamp = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: '关台灯', commitment_id: 'c1', commitment_revisions: { c1: 2 } } as const;
    const parcel = { id: 'rem-c2', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000 + 3000, title: '收快递', commitment_id: 'c2', commitment_revisions: { c2: 2 } } as const;
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    const writes = () => request.mock.calls.filter(([method]) => method === 'POST').map(([, path]) => path);
    await b.presence(presenceOf({ thought: null }));
    await b.cards([hint, lamp]);
    await flush(async () => vi.advanceTimersByTime(3000));
    await b.cards([hint, lamp, parcel]);
    await flush(async () => vi.advanceTimersByTime(60_000));
    expect(said('收快递')).not.toBeNull();
    expect(said('关台灯')).toBeNull();
    expect(writes()).toEqual([]);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    await flush(async () => {});
    expect(writes()).toEqual(['/commitments/c2/seen', '/commitments/c2/complete']);
    expect(collapse).toHaveBeenCalledWith('rem-c2');
    await b.cards([hint, lamp]);
    await flush(async () => vi.advanceTimersByTime(60_000));
    expect(said('关台灯')).not.toBeNull();
    expect(said('收快递')).toBeNull();
  });

  it('a due reminder posts no seen while she is hidden and the bubble does not draw it until she is back', async () => {
    const b = mountBubble();
    // Mounted again below: its stack read gets agentd's empty stack.
    const request = vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      ({ status: 200, body: path === '/stack?watched=1' ? { cards: [], history: [], pending_count: 0, notes: [], now: 0 } : {} }));
    const undock = b.dock();
    await b.cards([{ id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1', commitment_revisions: { c1: 2 } }]);
    expect(said('c1 组会')).toBeNull();
    expect(request.mock.calls.filter(([, path]) => String(path).endsWith('/seen'))).toHaveLength(0);
    await undock();
    expect(said('c1 组会')).not.toBeNull();
  });

  it('a due reminder under an approval card posts no seen until the approval goes, it is drawn and 关闭 is pressed', async () => {
    const approval = bubbleCards('confirm')!.cards[0]!;
    const reminder = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1', commitment_revisions: { c1: 2 } } as const;
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    const seen = () => request.mock.calls.filter(([, path]) => String(path).endsWith('/seen'));
    await b.presence(presenceOf());
    await b.cards([approval, reminder]);
    expect(screen.getByRole('alertdialog', { name: /^待批准：/ })).toBeTruthy();
    expect(screen.queryByText('c1 组会')).toBeNull();
    expect(seen()).toHaveLength(0);
    await b.cards([reminder]);
    screen.getByText('c1 组会');
    expect(seen()).toHaveLength(0);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(seen()).toEqual([['POST', '/commitments/c1/seen', { revision: 2 }, undefined]]);
  });

  it('a due reminder under a drop card does not run out and comes back once the drop card goes', async () => {
    vi.useFakeTimers();
    const drop = { id: 'drop-1', kind: 'notice', variant: 'drop', at: SAMPLED * 1000, title: '拖给角色', truncated: false, items: [{ kind: 'text', text: 'hello' }] };
    const reminder = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1', commitment_revisions: { c1: 2 } } as const;
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: {} });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse');
    const seen = () => request.mock.calls.filter(([, path]) => String(path).endsWith('/seen'));
    await b.presence(presenceOf());
    await b.cards([drop, reminder] as StackPayload['cards']);
    expect(screen.getByRole('dialog', { name: '拖给角色' })).toBeTruthy();
    expect(screen.queryByText('c1 组会')).toBeNull();
    await flush(async () => vi.advanceTimersByTime(20_000));
    expect(collapse).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog', { name: '拖给角色' })).getByRole('button', { name: '关闭' }));
    await b.cards([reminder]);
    screen.getByText('c1 组会');
    expect(seen()).toHaveLength(0);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(seen()).toEqual([['POST', '/commitments/c1/seen', { revision: 2 }, undefined]]);
  });
});

describe('a decision that fails after its approval card gave way says so where the bubble is', () => {
  const allow = () => within(screen.getByRole('alertdialog', { name: /^待批准：/ })).getByRole('button', { name: /批准$/ });
  /** The bubble with one approval, whose decision agentd refuses only when `refuse` is called. */
  async function deciding(docked = false) {
    const approval = bubbleCards('confirm')!.cards[0]!;
    const b = mountBubble();
    let refuse = () => {};
    const request = b.bridge.agentd.request.bind(b.bridge.agentd);
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation((method, path, body) => {
      if (method === 'POST' && path.startsWith('/approvals/')) {
        return new Promise<AgentdResponse<unknown>>((r) => {
          refuse = () => r({ status: 503, body: null, error: { code: 'busy', detail: '' } });
        });
      }
      if (path === '/stack?watched=1') return Promise.resolve({ status: 200, body: { cards: [], history: [], pending_count: 0, notes: [], now: 0 } });
      return request(method, path, body);
    });
    if (docked) b.dock();
    await b.presence(presenceOf({ thought: null }));
    await b.cards([approval]);
    await flush(async () => fireEvent.click(allow()));
    return { ...b, approval, refuse: () => flush(async () => refuse()) };
  }

  it('on the drop card that took its place', async () => {
    const b = await deciding();
    await b.cards([b.approval, { id: 'drop-1', kind: 'notice', variant: 'drop', at: SAMPLED * 1000, title: '拖给角色', truncated: false, items: [{ kind: 'text', text: 'hello' }] }]);
    await b.refuse();
    expect(within(screen.getByRole('dialog', { name: '拖给角色' })).getByRole('alert').textContent).toMatch(/\S/);
  });

  it('in the 通讯窗 opened meanwhile, without breaking off a recording in its capsule', async () => {
    const b = await deciding();
    const action = vi.spyOn(b.bridge.desktop, 'action').mockResolvedValue();
    await b.command({ kind: 'open', mode: 'input' });
    const box = within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox');
    await flush(async () => fireEvent.click(within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('button', { name: '语音输入' })));
    await b.refuse();
    expect(within(document.querySelector<HTMLElement>('[data-comm]')!).getByRole('alert').textContent).toMatch(/\S/);
    expect(within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('textbox')).toBe(box);
    expect(action.mock.calls.filter(([name]) => name === 'talk')).toEqual([['talk', 'start']]);
  });

  it('under the subtitle bar once the approval left', async () => {
    const b = await deciding(true);
    await b.line('c1', '我先去看看日志。', true);
    await b.cards([]);
    await b.refuse();
    expect(document.querySelector('[data-subtitle]')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/\S/);
  });
});

describe('her reply in the bubble: side answers, endings, errors and 停止', () => {
  it('a reset or a gap in the feed ends her open line with why', async () => {
    const b = mountBubble();
    await b.presence(presenceOf({ thought: null }));
    await b.send('line', { line_id: 'l1', text_delta: '我看看' });
    await b.send('reset');
    screen.getByText('与后台服务的连接中断过，本轮回复可能没有显示完整。可在主窗口「对话」里看完整回复，或重新发送');
    await b.accepted('u2');
    await b.send('gap');
    screen.getByText('与后台服务的连接中断过，本轮回复可能没有显示完整。可在主窗口「对话」里看完整回复，或重新发送');
  });

  it('an error says why and offers its next step, which opens the main window there', async () => {
    const b = mountBubble();
    const open = vi.spyOn(b.bridge.window, 'openMain');
    await b.presence(presenceOf({ thought: null }));
    await b.send('line', { line_id: 'e1', text_delta: '我去读一下', final: true, error: 'auth_expired' });
    screen.getByText('对话用的模型账号登录已过期，在设置的「AI 引擎」页重新登录后再试');
    expect(said('本轮回复出错，原因未知，未能完整输出。可重新发送；反复出现时在「诊断」复制诊断信息')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '前往登录' }));
    expect(open).toHaveBeenCalledWith(navRoute({ page: 'settings', group: 'kernel', item: 'kcur' }));
  });

  it('停止 on her thinking or streaming line cancels the turn; ✕ only hides the line', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 202, body: { generation: 2, cancelled: { line: true, speech: false, observation: false } } });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(request.mock.calls).toEqual([['POST', '/turn/cancel', { reason: 'client_cancel', line_id: 'u1' }]]);
    expect(screen.queryByRole('alert')).toBeNull();
    await b.line('u1', '我看看。');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(request.mock.calls).toHaveLength(2);
    await b.line('u1', '', true);
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
    await b.line('u2', '再说一句。');
    request.mockClear();
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
    expect(said('再说一句。')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('停止 on a side answer cancels that line, and a 停止 agentd could not carry out says so', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 409, body: null, error: { code: 'not_stopped' } });
    await b.presence(presenceOf({ thought: null }));
    await b.send('line', { line_id: 's1', text_delta: '我先查一下。', lane: 'side' });
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(request.mock.calls).toEqual([['POST', '/turn/cancel', { reason: 'client_cancel', line_id: 's1' }]]);
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：.*再点一次「停止」/);
  });

  it('停止 agentd carried out says so, though her line goes before it said a word', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation(async (_method, path) =>
      path === '/turn/cancel' ? { status: 202, body: { generation: 2, cancelled: { line: true, speech: false, observation: false } } } : { status: 200, body: {} });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    await b.send('line', { line_id: 'u1', final: true, cancelled: true });
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
    expect(said('已停止')?.getAttribute('role')).toBe('status');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('停止 in the subtitle bar says 已停止 there, not on the approval card waiting under it', async () => {
    const approval = bubbleCards('confirm')!.cards[0]!;
    const b = mountBubble();
    const request = b.bridge.agentd.request.bind(b.bridge.agentd);
    vi.spyOn(b.bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/turn/cancel' ? Promise.resolve({ status: 202, body: { generation: 2, cancelled: { line: true, speech: false, observation: false } } }) : request(method, path, body));
    b.dock();
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await b.line('u1', '我先想想，');
    await b.cards([approval]);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).queryByText('已停止')).toBeNull();
    expect(card.contains(said('已停止'))).toBe(false);
    expect(said('已停止')?.getAttribute('role')).toBe('status');
  });

  it('停止 that agentd did not take says it could not stop', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 0, body: null, error: { code: 'offline' } });
    await b.presence(presenceOf({ thought: null }));
    await b.accepted('u1');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(screen.getByRole('alert').textContent).toMatch(/^未能停止：/);
  });
});

describe('her own line or thought put away unseen goes unread for the status chip', () => {
  const OWN = { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟', dwell_min: 12 };
  const ASK = '要不要我帮你把报错整理一下？';
  const run = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

  it('a thought or her own line its timer put away is reported; a reply to the user and a line in the subtitle bar are not', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const unread = unreadCalls(vi.spyOn(b.bridge.agentd, 'request'));
    await b.presence(presenceOf());
    await run(lingerMs(THOUGHT.text) + 100);
    expect(unread.mock.calls).toEqual([[{ kind: 'thought', id: 't1', text: THOUGHT.text }]]);
    // Each next line comes within 90 s, so in the talk float with the ones before: each goes unread once, with its float.
    await b.line('d-pro', ASK, true, OWN);
    await run(TALK_GONE_MS);
    await b.line('c1', '我先去看看日志。', true);
    await run(TALK_GONE_MS);
    expect(unread.mock.calls).toEqual([[{ kind: 'thought', id: 't1', text: THOUGHT.text }], [{ kind: 'line', id: 'd-pro', text: ASK }]]);
    b.dock();
    await b.line('d-2', ASK, true, OWN);
    await run(lingerMs(ASK) + 100);
    expect(unread.mock.calls).toHaveLength(2);
  });

  it('her own line held back by an approval the user worked on goes unread once it shows and runs out', async () => {
    vi.useFakeTimers();
    const approval = bubbleCards('confirm')!.cards[0]!;
    const b = mountBubble();
    const unread = unreadCalls(vi.spyOn(b.bridge.agentd, 'request'));
    await b.presence(presenceOf({ thought: null }));
    await b.line('d-pro', ASK, true, OWN);
    await b.cards([approval]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    await b.cards([]);
    screen.getByText(ASK);
    await run(lingerMs(ASK) + 100);
    expect(unread.mock.calls).toEqual([[{ kind: 'line', id: 'd-pro', text: ASK }]]);
  });

  it('her own line a due reminder jumped ahead of goes unread once it runs out under the reminder', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const unread = unreadCalls(vi.spyOn(b.bridge.agentd, 'request'));
    await b.presence(presenceOf({ thought: null }));
    await b.line('d-pro', ASK, true, OWN);
    screen.getByText(ASK);
    await b.cards([{ id: 'rem-c1', kind: 'notice', variant: 'reminder', at: SAMPLED * 1000, title: 'c1 组会', commitment_id: 'c1', commitment_revisions: { c1: 2 } }]);
    expect(said(ASK)).toBeNull();
    await run(lingerMs(ASK));
    await run(500);
    expect(unread.mock.calls).toEqual([[{ kind: 'line', id: 'd-pro', text: ASK }]]);
  });

  it('a thought agentd did not keep as unread stays in the bubble and goes unread when its time runs out again', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    const real = b.bridge.agentd.request.bind(b.bridge.agentd);
    let down = true;
    const request = vi.spyOn(b.bridge.agentd, 'request').mockImplementation((method, path, body, headers) =>
      down && path === '/desktop/inbox/unread' ? Promise.resolve({ status: 0, body: null, error: { code: 'offline' } }) : real(method, path, body, headers));
    const unread = unreadCalls(request);
    await b.presence(presenceOf());
    await run(lingerMs(THOUGHT.text) + 100);
    expect(unread.mock.calls).toHaveLength(1);
    expect(said(THOUGHT.text)).not.toBeNull();
    down = false;
    await run(lingerMs(THOUGHT.text) + 100);
    expect(unread.mock.calls).toEqual([[{ kind: 'thought', id: 't1', text: THOUGHT.text }], [{ kind: 'thought', id: 't1', text: THOUGHT.text }]]);
    expect(said(THOUGHT.text)).toBeNull();
  });
});

describe('her lines one after another come together in the talk float', () => {
  const REPLY = '测试全绿了，一共 1837 条。';
  const LOOK = '你屏幕上那个终端又报了一个超时。';
  const LATER = '要不要我去看一下？';
  /** The words of the rows above her newest line, oldest first. */
  const past = () => [...document.querySelectorAll('[data-past]:not([inert] *)')].map((el) => el.textContent);

  it('keeps every line of a batch that arrives at once, not only the last', async () => {
    const b = mountBubble();
    await b.presence(presenceOf({ thought: null }));
    await flush(async () => {
      for (const [id, text] of [['p1', REPLY], ['p2', LOOK], ['p3', LATER]] as const) {
        const data = JSON.stringify({ line_id: id, text_delta: text, final: true, cancelled: false, error: null, lane: 'character', reason: null });
        b.feed({ event: 'line', id, data });
      }
    });
    screen.getByText(LATER);
    expect(past()).toEqual([REPLY, LOOK]);
  });

  it('a line a card without a timer jumped ahead of runs out by its own time, and her next line 90 s on comes alone', async () => {
    vi.useFakeTimers();
    const broken = { id: 'avatar-loading', kind: 'notice', variant: 'loading', at: SAMPLED * 1000, phase: 'failed', title: '角色进程没能启动' } as const;
    const b = mountBubble();
    await b.presence(presenceOf({ thought: null }));
    await b.line('p1', REPLY, true);
    screen.getByText(REPLY);
    await b.cards([broken]);
    await flush(async () => vi.advanceTimersByTime(lingerMs(REPLY)));
    await flush(async () => vi.advanceTimersByTime(500));
    await b.cards([]);
    expect(said(REPLY)).toBeNull();
    await flush(async () => vi.advanceTimersByTime(91_000));
    await b.line('p2', LOOK, true);
    screen.getByText(LOOK);
    expect(past()).toEqual([]);
  });
});

it('puts the subtitle\'s ✕ at the right end of her line, not of the grey line before it', () => {
  const bar: Bar = { id: 'a', kind: 'main', text: '现在这句', phase: 'linger', reason: null, error: null, held: false, left: 4000, total: 4000 };
  render(<Subtitle bar={bar} side={null} prev="上一句" name="示例甲" onOpen={() => {}} go={() => {}} acts={null} close={<button type="button">关闭</button>} timer={null} speaking={false} hovered />);
  const band = document.querySelector('[data-subtitle]')!.parentElement!;
  expect(band.contains(screen.getByRole('button', { name: '关闭' }))).toBe(true);
  expect(band.textContent).not.toContain('上一句');
});

it('says what to do when her offer could not be sent because agentd or the AI engine is not up', async () => {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValueOnce({ ok: false, reason: 'agentd' }).mockResolvedValueOnce({ ok: false, reason: 'kernel' });
  render(<Thought thought={{ id: 't1', text: '要不要歇一下？', offer: '好', reply: '好，歇一下' }} />);
  await flush(async () => fireEvent.click(screen.getByRole('button', { name: '好' })));
  screen.getByText('发送失败：后台服务未运行。请重启后台服务，再点一次');
  await flush(async () => fireEvent.click(screen.getByRole('button', { name: '好' })));
  screen.getByText('发送失败：AI 引擎未就绪。请在设置的「AI 引擎」页重新检测，再点一次');
  expect(say).toHaveBeenCalledTimes(2);
});
