import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { MockResponse, MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS, WIRE_RUNS } from '../../src/mock/fixtures';
import { C1_TURNS, HANDOVER } from '../../src/mock/fixtures/chatDemo';
import { createQueryClient } from '../../src/data/queryClient';
import { C1, C2, C3, C6 } from '../../src/mock/fixtures/ids';
import { openTaskChat } from '../../src/shell/chatInput';
import { box, chatBridge, live, mountChat, press, sendLive, tab, takesLines, topics, type } from './chatPage';

const FILE = { handle: 'h-file', displayName: '销量.csv' };
const MESSAGES = '/conversations/:id/messages';
const files: Parameters<typeof chatBridge>[1] = (base) => ({ files: { ...base.files, pickFile: async () => FILE } });
const goToHer = async (thread: HTMLElement) => {
  fireEvent.click(tab('佩丽卡'));
  await within(thread).findByText('不急。看完告诉我一声就行。');
};
const attach = async (thread: HTMLElement) => {
  fireEvent.click(within(thread).getByRole('button', { name: '附加' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '添加文件或图片' }));
  await within(thread).findByText(FILE.displayName);
};

it('a reply names the memories taken from it, also those taken later, and opens the first', async () => {
  const learned = [{ id: 'fact-1', text: '喜欢按项目分组' }];
  let taken = false;
  const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: C1_TURNS.map((t) => ({ ...t, learned: taken && t.turn_id === 'tr7' ? learned : undefined })), before: null } }) }]);
  const thread = await mountChat();
  expect(within(thread).queryByRole('button', { name: /新增记忆/ })).toBeNull();
  taken = true;
  b.emit('memory', { action: 'extracted', count: 1 });
  fireEvent.click(await within(thread).findByRole('button', { name: '新增记忆 1 条' }));
  expect(window.location.hash).toContain('fact-1');
});

describe('a line and its files are never lost or sent unasked', () => {
  it('⌘N on an archived topic, which has no input, puts the words typed in ⌘K into her active one, unsent', async () => {
    const b = chatBridge();
    const thread = await mountChat(`&conv=${C6}`, '已归档话题');
    act(() => openTaskChat('整理会议纪要'));
    await waitFor(() => expect(box(thread).value).toBe('整理会议纪要'));
    expect(document.activeElement).toBe(box(thread));
    expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([]);
  });

  it('to a character off the desktop: 取消 sends nothing and keeps the draft; 切换并发送 makes the scope once and sends', async () => {
    const b = chatBridge([{ method: 'POST', path: '/agent/scopes', handler: () => ({ status: 201, body: { scope_id: 'scope-1', unsupported: [] } }) }], files);
    let thread = await mountChat();
    await goToHer(thread);
    await attach(thread);
    type(thread, '汇总一下');
    press(thread);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(box(thread).value).toBe('汇总一下');
    expect(within(thread).getByText(FILE.displayName)).toBeTruthy();
    expect(b.of('POST', '/agent/scopes')).toEqual([]);
    press(thread);
    await screen.findByRole('dialog');
    cleanup();
    thread = await mountChat();
    await goToHer(thread);
    press(thread);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '切换并发送' }));
    await waitFor(() => expect(b.of('POST', `/conversations/${HANDOVER}/messages`)).toEqual([{ text: '汇总一下', scope_id: 'scope-1' }]));
    expect(b.of('POST', '/agent/scopes')).toEqual([{ files: [FILE] }]);
    await waitFor(() => expect(box(thread).value).toBe(''));
  });

  it('a file taken out of the tray is not sent', async () => {
    const b = chatBridge([takesLines()], files);
    const thread = await mountChat();
    await attach(thread);
    fireEvent.click(within(thread).getByRole('button', { name: `移除 ${FILE.displayName}` }));
    await sendLive(thread, '不带了', 'line-1');
    expect(b.of('POST', '/agent/scopes')).toEqual([]);
    expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([{ text: '不带了' }]);
  });

  it('files agentd left out of the line are counted once it is sent', async () => {
    chatBridge([takesLines(), { method: 'POST', path: '/agent/scopes', handler: () => ({ status: 201, body: { scope_id: 'scope-1', unsupported: [{ path: '/b.bin', reason: 'unsupported_type' }] } }) }], files);
    const thread = await mountChat();
    await attach(thread);
    await sendLive(thread, '看看', 'line-1');
    expect(await within(thread).findByText('1 个文件未能附加')).toBeTruthy();
  });

  it('files agentd left out are still counted when the line goes only on 重新发送', async () => {
    let n = 0;
    chatBridge([{ method: 'POST', path: MESSAGES, handler: () => (n++ === 0 ? { status: 500, body: { error: 'internal_error' } } : { status: 202, body: { line_id: 'line-1', generation: 1, run_id: 'run-1' } }) },
      { method: 'POST', path: '/agent/scopes', handler: () => ({ status: 201, body: { scope_id: 'scope-1', unsupported: [{ path: '/b.bin', reason: 'unsupported_type' }] } }) }], files);
    const thread = await mountChat();
    await attach(thread);
    type(thread, '看看');
    press(thread);
    fireEvent.click(await within(thread).findByRole('button', { name: '重新发送' }));
    expect(await within(thread).findByText('1 个文件未能附加')).toBeTruthy();
  });

  it('files agentd refuses stay in the tray with the text, and no line goes', async () => {
    const b = chatBridge([{ method: 'POST', path: '/agent/scopes', handler: () => ({ status: 503, body: { error: 'agent_unavailable' } }) }], files);
    const thread = await mountChat();
    await attach(thread);
    type(thread, '汇总一下');
    press(thread);
    expect(await within(thread).findByText(/附件未能附加/)).toBeTruthy();
    expect(within(thread).getByText(FILE.displayName)).toBeTruthy();
    expect(box(thread).value).toBe('汇总一下');
    expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([]);
  });

  it('a line that failed is kept with its own topic, also after the page was left, and 重新发送 goes there', async () => {
    let fail = (_: MockResponse) => {};
    let n = 0;
    const b = chatBridge([{ method: 'POST', path: MESSAGES, handler: () => (n++ === 0 ? new Promise<MockResponse>((r) => (fail = r)) : { status: 202, body: { line_id: 'line-2', generation: 1, run_id: 'run-2' } }) }]);
    let thread = await mountChat();
    type(thread, '统计表好了吗？');
    press(thread);
    await waitFor(() => expect(n).toBe(1));
    cleanup();
    thread = await mountChat();
    await act(async () => fail({ status: 500, body: { error: 'internal_error' } }));
    expect(within(thread).getByText(/发送失败/)).toBeTruthy();
    await goToHer(thread);
    expect(within(thread).queryByText(/发送失败/)).toBeNull();
    cleanup();
    thread = await mountChat();
    expect(await within(thread).findByText(/发送失败/)).toBeTruthy();
    expect(live(thread)).toHaveLength(0);
    fireEvent.click(within(thread).getByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([{ text: '统计表好了吗？' }, { text: '统计表好了吗？' }]));
    await waitFor(() => expect(within(thread).queryByText(/发送失败/)).toBeNull());
  });

  it('重新发送 pressed twice sends a line with the window once, though the window is looked up first', async () => {
    let found = (_: unknown) => {};
    let n = 0;
    const b = chatBridge([{ method: 'POST', path: MESSAGES, handler: () => (n++ === 0 ? { status: 500, body: { error: 'internal_error' } } : { status: 202, body: { line_id: 'line-2', generation: 1, run_id: 'run-2' } }) }]);
    const thread = await mountChat();
    fireEvent.click(within(thread).getByRole('button', { name: '附加' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /^附带当前屏幕识读/ }));
    type(thread, '看下这个');
    press(thread);
    const again = await within(thread).findByRole('button', { name: '重新发送' });
    const window_ = await window.agenticComplex!.app.lookTarget();
    window.agenticComplex!.app.lookTarget = () => new Promise((r) => (found = r as typeof found));
    const first = found;
    fireEvent.click(again);
    await waitFor(() => expect(found).not.toBe(first));
    const second = found;
    fireEvent.click(again);
    await act(async () => (second(window_), found(window_)));
    await waitFor(() => expect(within(thread).queryByText(/发送失败/)).toBeNull());
    expect(b.of('POST', `/conversations/${C1}/messages`)).toHaveLength(2);
  });

  it('while the list of topics cannot be read, a line opens no new topic and stays in the input', async () => {
    const b = chatBridge([{ method: 'GET', path: '/conversations', handler: () => ({ status: 500, body: { error: 'internal_error' } }) }]);
    const thread = await mountChat('', /^读取话题失败/);
    type(thread, '在吗');
    press(thread);
    expect(await screen.findByText(/未发送：话题列表没能读取/)).toBeTruthy();
    expect(b.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/conversations'))).toEqual([]);
    expect(box(thread).value).toBe('在吗');
  });
});

describe('a line to a topic that is not active', () => {
  /** agentd's topics with one active: a line goes only to that one. */
  function topicServer(busy = false) {
    let on = C1;
    const routes: MockRoute[] = [
      { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS.map((c) => ({ ...c, active: c.id === on })), busy } }) },
      { method: 'POST', path: '/conversations/:id/activate', handler: ({ params }) => ((on = params.id!), { status: 200, body: {} }) },
      { method: 'POST', path: MESSAGES, handler: ({ params }) => (params.id === on ? { status: 202, body: { line_id: 'line-1', generation: 1, run_id: 'run-1' } } : { status: 409, body: { error: 'conversation_not_active' } }) },
    ];
    return { routes, activate: (id: string) => (on = id) };
  }

  it('makes the shown topic active again when another client changed it, and the line goes there', async () => {
    const s = topicServer();
    chatBridge(s.routes);
    const thread = await mountChat();
    s.activate(C2);
    await sendLive(thread, '统计表好了吗？', 'line-1');
    expect(within(thread).queryByText(/发送失败/)).toBeNull();
  });

  it('新话题 opens again when the background job that kept the topic busy ends', async () => {
    let busy = true;
    const b = chatBridge([{ method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy } }) }]);
    await mountChat();
    const fresh = () => screen.getByRole<HTMLButtonElement>('button', { name: /新话题/ });
    await waitFor(() => expect(fresh().disabled).toBe(true));
    busy = false;
    b.emit('work', { id: 'job-1', state: 'done', run_id: 'bg-1', conversation_id: C1 });
    await waitFor(() => expect(fresh().disabled).toBe(false));
  });

  it('many pieces of work changing at once reads the topic again, its turns too', async () => {
    const b = chatBridge([]);
    await mountChat();
    const turns = () => b.calls.filter((c) => c.method === 'GET' && c.path.startsWith(`/conversations/${C1}/turns`)).length;
    const before = turns();
    b.emit('work', { id: 'job-1', state: null, run_id: null, conversation_id: null });
    await act(async () => {});
    expect(turns()).toBe(before);
    b.emit('work', { id: null, state: null, run_id: null, conversation_id: null });
    await waitFor(() => expect(turns()).toBeGreaterThan(before));
  });

  it('新话题 is off from the send until agentd says the topic is free, which it does after the line ends', async () => {
    let busy = false;
    const b = chatBridge([{ method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy } }) }, takesLines()]);
    const thread = await mountChat();
    const fresh = () => screen.getByRole<HTMLButtonElement>('button', { name: /新话题/ });
    await sendLive(thread, '统计表好了吗？', 'line-1');
    expect(fresh().disabled).toBe(true);
    busy = true;
    b.emit('turn_accepted', { line_id: 'line-1', conversation_id: C1 });
    await act(async () => b.emit('line', { line_id: 'line-1', text_delta: '好了。', final: true, conversation_id: C1 }));
    expect(fresh().disabled).toBe(true);
    busy = false;
    b.emit('conversation', { action: 'settled', conversation_id: C1 });
    await waitFor(() => expect(fresh().disabled).toBe(false));
  });

  it('sends nothing while she works, and keeps the draft', async () => {
    const b = chatBridge(topicServer(true).routes);
    const thread = await mountChat(`&conv=${C2}`, /超时阈值是 1.5 s/);
    type(thread, '继续查一下');
    press(thread);
    expect(b.of('POST', `/conversations/${C2}/messages`)).toEqual([]);
    expect(box(thread).value).toBe('继续查一下');
  });
});

it('a quoted reply goes out with its turn', async () => {
  const b = chatBridge([takesLines()]);
  const thread = await mountChat();
  fireEvent.contextMenu(within(thread).getByText(/^改好了：Companion/), { clientX: 10, clientY: 10 });
  fireEvent.click(screen.getByRole('menuitem', { name: '引用回复' }));
  await sendLive(thread, '好', 'line-1');
  expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([{ text: '好', quote_turn: { turn_id: 'tr7', part: 'reply' } }]);
});

describe('a live reply', () => {
  it('is drawn as an aside when agentd answers it beside a running reply, whatever the list of runs says', async () => {
    let side = true, n = 0;
    chatBridge([
      { method: 'GET', path: '/agent/runs', handler: () => ({ status: 200, body: { runs: side ? [] : WIRE_RUNS } }) },
      { method: 'POST', path: MESSAGES, handler: () => (++n, { status: 202, body: { line_id: `line-${n}`, generation: 1, run_id: `run-${n}`, side } }) },
    ]);
    const thread = await mountChat();
    expect((await sendLive(thread, '进度如何？', 'line-1')).querySelector('[data-kind="side"]')).not.toBeNull();
    side = false;
    expect((await sendLive(thread, '再说一次', 'line-2')).querySelector('[data-kind="side"]')).toBeNull();
  });

  it('keeps the words that came before the send was answered', async () => {
    let take = (_: MockResponse) => {};
    const b = chatBridge([{ method: 'POST', path: MESSAGES, handler: () => new Promise<MockResponse>((r) => (take = r)) }]);
    const thread = await mountChat();
    type(thread, '先核对统计');
    press(thread);
    await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toHaveLength(1));
    b.emit('line', { line_id: 'other', text_delta: '另一个会话', final: true, conversation_id: 'other' });
    b.emit('line', { line_id: 'line-1', text_delta: '已经核对。', conversation_id: C1 });
    b.emit('line', { line_id: 'line-1', text_delta: '共三条。', final: true, conversation_id: C1 });
    await act(async () => take({ status: 202, body: { line_id: 'line-1', generation: 1, run_id: 'run-1' } }));
    expect(await within(live(thread)[0]!).findByText('已经核对。共三条。')).toBeTruthy();
  });

  it('that agentd could not store keeps her whole reply in place of the part it has, and says so', async () => {
    let turns: unknown[] = C1_TURNS;
    const b = chatBridge([takesLines(), { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns, before: null, running: [] } }) }]);
    const thread = await mountChat();
    await sendLive(thread, '统计表好了吗？', 'line-1');
    turns = [...C1_TURNS, { ...C1_TURNS[0]!, id: 9001, turn_id: 'line-1', user_text: '统计表好了吗？', reply: '好了，', state: 'failed' }];
    await act(async () => b.emit('line', { line_id: 'line-1', text_delta: '好了，共三条。', final: true, saved: false, conversation_id: C1 }));
    expect(await within(live(thread)[0]!).findByText('没有保存：磁盘可能已满。')).toBeTruthy();
    expect(within(thread).getByText('好了，共三条。')).toBeTruthy();
    expect(within(thread).queryByText('好了，')).toBeNull();
    expect(within(thread).getAllByText('统计表好了吗？')).toHaveLength(1);
  });

  it('stays in the topic it was sent from', async () => {
    chatBridge([takesLines()]);
    const thread = await mountChat();
    await sendLive(thread, '统计表好了吗？', 'line-1');
    await goToHer(thread);
    expect(live(thread)).toHaveLength(0);
    fireEvent.click(tab('祀'));
    await waitFor(() => expect(live(thread)).toHaveLength(1));
  });
});

describe('the turn agentd is answering', () => {
  const answering = (reply: string, seq: number) => ({ turn_id: 'line-7', user_text: '说个长的', reply, started_at: NOW / 1000, generation: 3, side: false, seq });

  it('shows on return with every word once, and goes on', async () => {
    let answer = (_: MockResponse) => {};
    const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => new Promise<MockResponse>((r) => (answer = r)) }]);
    const thread = await mountChat('', '周报整理');
    b.emit('line', { seq: 11, line_id: 'line-7', text_delta: '第二句。', conversation_id: C1 });
    b.emit('line', { seq: 12, line_id: 'line-7', text_delta: '第三句。', conversation_id: C1 });
    await act(async () => answer({ status: 200, body: { turns: [], before: null, running: [answering('第一句。第二句。', 11)] } }));
    expect(await within(thread).findByText('第一句。第二句。第三句。')).toBeTruthy();
    expect(within(thread).getByText('说个长的')).toBeTruthy();
    expect(within(thread).queryByText('早上好呀')).toBeNull();
    b.emit('line', { seq: 13, line_id: 'line-7', text_delta: '第四句。', conversation_id: C1 });
    expect(await within(thread).findByText('第一句。第二句。第三句。第四句。')).toBeTruthy();
  });

  it('shows when the line was said elsewhere, and once when it was sent here', async () => {
    let running: unknown[] = [];
    let take = (_: MockResponse) => {};
    const b = chatBridge([
      { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: C1_TURNS, before: null, running } }) },
      { method: 'POST', path: MESSAGES, handler: () => new Promise<MockResponse>((r) => (take = r)) },
    ]);
    const thread = await mountChat();
    type(thread, '说个长的');
    press(thread);
    await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toHaveLength(1));
    running = [answering('', 0)];
    await act(async () => b.emit('turn_accepted', { line_id: 'line-7', conversation_id: C1 }));
    expect(live(thread)).toHaveLength(1);
    await act(async () => take({ status: 202, body: { line_id: 'line-7', generation: 3, run_id: 'line-7' } }));
    expect(live(thread)).toHaveLength(1);
    running = [answering('', 0), { ...answering('', 0), turn_id: 'line-8', user_text: '快速输入说的' }];
    b.emit('turn_accepted', { line_id: 'line-8', conversation_id: C1 });
    expect(await within(thread).findByText('快速输入说的')).toBeTruthy();
  });

  it('is read again once when the feed lost events', async () => {
    const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: C1_TURNS, before: null, running: [] } }) }]);
    await mountChat();
    const reads = () => b.of('GET', `/conversations/${C1}/turns`).length;
    const before = reads();
    await act(async () => b.emit('gap', {}));
    await act(async () => {});
    expect(reads() - before).toBe(1);
  });

  it('leaves the page when its topic is deleted', async () => {
    const b = chatBridge([takesLines()]);
    const thread = await mountChat();
    await sendLive(thread, '悄悄话', 'line-1');
    b.emit('conversation', { action: 'deleted', conversation_id: C2 });
    expect(live(thread)).toHaveLength(1);
    b.emit('conversation', { action: 'deleted', conversation_id: C1 });
    await waitFor(() => expect(live(thread)).toHaveLength(0));
  });

  it.each([[C2, 'not on screen'], [C1, 'on screen']])('is not kept of a deleted topic (%s, %s)', async (id) => {
    const gone = new Set<string>();
    const b = chatBridge([{ method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS.filter((c) => !gone.has(c.id)), busy: false } }) }]);
    const client = createQueryClient();
    const thread = await mountChat(`&conv=${C2}`, /超时阈值是 1.5 s/, client);
    fireEvent.click(within(topics()).getByText(WIRE_CONVERSATIONS.find((c) => c.id === C1)!.title));
    await within(thread).findByText('按项目分组，不要按日期。');
    const reads = () => b.calls.filter((c) => c.path.startsWith(`/conversations/${id}/turns`)).length;
    const before = reads();
    expect(client.getQueryData(['chat-turns', id])).toBeTruthy();
    gone.add(id);
    b.emit('conversation', { action: 'deleted', conversation_id: id });
    await waitFor(() => expect(client.getQueryData(['chat-turns', id])).toBeUndefined());
    expect(reads()).toBe(before);
  });

  it('is over when it ended while the topic was first read', async () => {
    const reads: Array<(r: MockResponse) => void> = [];
    const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => new Promise<MockResponse>((r) => reads.push(r)) }]);
    const thread = await mountChat('', '周报整理');
    b.emit('line', { seq: 13, line_id: 'line-7', text_delta: '', final: true, conversation_id: C1 });
    await act(async () => reads[0]!({ status: 200, body: { turns: C1_TURNS, before: null, running: [answering('第一句。', 11)] } }));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[1]!({ status: 200, body: { turns: C1_TURNS, before: null, running: [] } }));
    await within(thread).findAllByText('按项目分组，不要按日期。');
    expect(live(thread)).toHaveLength(0);
  });

  it('shows when the read that an earlier visit began comes through after the return', async () => {
    const reads: Array<(r: MockResponse) => void> = [];
    chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => new Promise<MockResponse>((r) => reads.push(r)) }]);
    const client = createQueryClient();
    await mountChat('', '周报整理', client);
    cleanup();
    const thread = await mountChat('', '周报整理', client);
    await act(async () => reads.forEach((r) => r({ status: 200, body: { turns: C1_TURNS, before: null, running: [answering('第一句。', 11)] } })));
    await waitFor(() => expect(live(thread)).toHaveLength(1));
  });

  it('shows after a return while a read of two pages, whose newest came before it, is still out', async () => {
    const older = C1_TURNS.map((t, i) => ({ ...t, id: i - 100, turn_id: `old-${i}`, user_text: `旧话${i}` }));
    const held: Array<() => void> = [];
    let hold = false;
    chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => {
      if (!query.has('before')) return { status: 200, body: { turns: C1_TURNS, before: 5, running: [answering('第一句。', 11)] } };
      const page = { status: 200, body: { turns: older, before: null, running: [] } };
      return hold ? new Promise<MockResponse>((resolve) => held.push(() => resolve(page))) : page;
    } }]);
    const client = createQueryClient();
    let thread = await mountChat('', undefined, client);
    fireEvent.click(within(thread).getByRole('button', { name: '加载更早的消息' }));
    await waitFor(() => expect(thread.textContent).toContain('旧话0'));
    cleanup();
    hold = true;
    await mountChat('', undefined, client);
    await waitFor(() => expect(held).toHaveLength(1));
    cleanup();
    thread = await mountChat('', undefined, client);
    hold = false;
    await act(async () => held.forEach((give) => give()));
    await waitFor(() => expect(live(thread)).toHaveLength(1));
  });

  it.each(['an older page', 'every page'])('with two pages kept and a read on return that fails for %s, shows what the newest page last said', async (failing) => {
    const older = C1_TURNS.map((t, i) => ({ ...t, id: i - 100, turn_id: `old-${i}`, user_text: `旧话${i}` }));
    const ended = failing === 'an older page';
    let back = false, up = true;
    const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => !up && (!ended || query.has('before')) ? { status: 503, body: { error: 'unavailable' } }
      : query.has('before') ? { status: 200, body: { turns: older, before: null, running: [] } }
      : { status: 200, body: { turns: C1_TURNS, before: 5, running: back && ended ? [] : [answering('第一句。', 11)] } } }]);
    const client = createQueryClient();
    let thread = await mountChat('', undefined, client);
    fireEvent.click(within(thread).getByRole('button', { name: '加载更早的消息' }));
    await waitFor(() => expect(thread.textContent).toContain('旧话0'));
    cleanup();
    back = true;
    up = false;
    const read = b.calls.length;
    thread = await mountChat('', undefined, client);
    await waitFor(() => expect(b.calls.slice(read).filter((c) => c.path === `/conversations/${C1}/turns${ended ? '?before=5' : ''}`)).not.toHaveLength(0));
    await waitFor(() => expect(live(thread)).toHaveLength(0));
    if (ended) return;
    up = true;
    b.emit('turn_accepted', { line_id: 'line-7', conversation_id: C1 });
    await waitFor(() => expect(live(thread)).toHaveLength(1));
  });

  it('is not taken from the copy of an earlier visit when the read on return fails, also once an older page came', async () => {
    let up = true;
    const older = C1_TURNS.map((t, i) => ({ ...t, id: i - 100, turn_id: `old-${i}`, user_text: `旧话${i}` }));
    const b = chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => query.has('before') ? { status: 200, body: { turns: older, before: null, running: [] } }
      : up ? { status: 200, body: { turns: C1_TURNS, before: 5, running: [answering('第一句。', 11)] } } : { status: 503, body: { error: 'unavailable' } } }]);
    const client = createQueryClient();
    expect(live(await mountChat('', undefined, client))).toHaveLength(1);
    cleanup();
    up = false;
    const read = b.calls.length;
    const thread = await mountChat('', undefined, client);
    await waitFor(() => expect(b.calls.slice(read).some((c) => c.path === `/conversations/${C1}/turns`)).toBe(true));
    await waitFor(() => expect(live(thread)).toHaveLength(0));
    fireEvent.click(within(thread).getByRole('button', { name: '加载更早的消息' }));
    await waitFor(() => expect(thread.textContent).toContain('旧话0'));
    expect(live(thread)).toHaveLength(0);
  });
});

it('a reply names the memories it used in its menu', async () => {
  chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: C1_TURNS.map((t) => (t.turn_id === 'tr7' ? { ...t, used: [{ id: 'fact-1', text: '喜欢按项目分组' }] } : { ...t, used: undefined })), before: null } }) }]);
  const thread = await mountChat();
  const items = async (text: RegExp) => {
    fireEvent.contextMenu(await within(thread).findByText(text));
    const found = screen.getAllByRole('menuitem').map((x) => x.textContent);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    return found;
  };
  expect(await items(/^改好了/)).toContain('查看引用的 1 条记忆');
  expect((await items(/^初步看是/)).join()).not.toContain('引用的');
});

describe('rapid topic switching', () => {
  function versionedServer() {
    let on = C1;
    const revs = new Map(WIRE_CONVERSATIONS.map((c) => [c.id, c.revision]));
    let release!: () => void;
    let held = false;
    const gate = new Promise<void>((r) => { release = r; });
    const routes: MockRoute[] = [
      {
        method: 'GET',
        path: '/conversations',
        handler: () => ({
          status: 200,
          body: { conversations: WIRE_CONVERSATIONS.map((c) => ({ ...c, active: c.id === on, revision: revs.get(c.id)! })), busy: false },
        }),
      },
      {
        method: 'POST',
        path: '/conversations/:id/activate',
        handler: async ({ params, body }) => {
          const id = params.id!;
          if (!held) {
            held = true;
            await gate;
          }
          const expected = (body as { expected_version?: number } | undefined)?.expected_version;
          if (expected == null || expected !== revs.get(id)) return { status: 409, body: { error: 'version_conflict' } };
          revs.set(id, expected + 1);
          on = id;
          return { status: 200, body: {} };
        },
      },
    ];
    return { routes, release };
  }

  it('does not re-activate the same topic on double-click or A-B-A while activation is in flight', async () => {
    const s = versionedServer();
    const b = chatBridge(s.routes);
    await mountChat();
    const nav = topics();
    fireEvent.click(within(nav).getByRole('button', { name: /HostLink 断线排查/ }));
    await waitFor(() => expect(b.of('POST', `/conversations/${C2}/activate`)).toHaveLength(1));
    fireEvent.click(within(nav).getByRole('button', { name: /HostLink 断线排查/ }));
    fireEvent.click(within(nav).getByRole('button', { name: /十月开销汇总/ }));
    fireEvent.click(within(nav).getByRole('button', { name: /HostLink 断线排查/ }));
    await act(async () => s.release());
    await act(async () => {});
    expect(b.of('POST', `/conversations/${C2}/activate`)).toHaveLength(1);
    expect(b.of('POST', `/conversations/${C3}/activate`)).toHaveLength(0);
    expect(screen.queryByText(/切换话题失败/)).toBeNull();
  });
});
