import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { WireTurn } from '../../src/domain';
import type { MockResponse } from '../../src/mock';
import { WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { C1_TURNS } from '../../src/mock/fixtures/chatDemo';
import { C1, C2 } from '../../src/mock/fixtures/ids';
import { chatBridge, mountChat, press, sendLive, takesLines, topics, type } from './chatPage';
import { forgetFailures } from '../../src/pages/chat/useSendState';

const WIRE_TURNS = [C1_TURNS[0]!, C1_TURNS[2]!];
const TITLE = 'HostLink 断线排查';
const choose = (title: string, name: RegExp | string) => {
  fireEvent.contextMenu(within(topics()).getByText(title), { clientX: 40, clientY: 60 });
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
};

it('older turns load on demand, and a line that ends meanwhile stays shown', async () => {
  const older: WireTurn = { ...WIRE_TURNS[0]!, id: 120, turn_id: 'tr1', user_text: '上周的周报也在吗？', reply: '在。' };
  const oldest: WireTurn = { ...WIRE_TURNS[0]!, id: 50, turn_id: 'tr0', user_text: '上个月的也要', reply: '找到了。' };
  const later: WireTurn = { ...WIRE_TURNS[1]!, id: 410, turn_id: 'line-new', user_text: '再加一份月报', reply: '好的。' };
  let landed = false;
  let release = (_: MockResponse) => {};
  const page = (turns: WireTurn[], before: number | null): MockResponse => ({ status: 200, body: { turns, before } });
  const b = chatBridge([{
    method: 'GET',
    path: '/conversations/:id/turns',
    handler: ({ query }) => query.get('before') === '301' ? page([older], 120)
      : query.get('before') === '120' ? new Promise<MockResponse>((r) => (release = r))
      : page(landed ? [...WIRE_TURNS, later] : WIRE_TURNS, 301),
  }]);
  const thread = await mountChat();
  fireEvent.click(await within(thread).findByRole('button', { name: '加载更早的消息' }));
  await within(thread).findByText('上周的周报也在吗？');
  fireEvent.click(within(thread).getByRole('button', { name: '加载更早的消息' }));
  await waitFor(() => expect(b.calls.some((c) => c.path.endsWith('before=120'))).toBe(true));
  landed = true;
  b.emit('line', { line_id: 'line-new', conversation_id: C1, final: true, text_delta: '' });
  expect(await within(thread).findByText('再加一份月报')).toBeTruthy();
  await act(async () => release(page([oldest], null)));
  await new Promise((r) => setTimeout(r, 50));
  expect(within(thread).getByText('再加一份月报')).toBeTruthy();
  expect(within(thread).getByText('上周的周报也在吗？')).toBeTruthy();
});

describe('changes to a topic', () => {
  const { revision } = WIRE_CONVERSATIONS.find((c) => c.id === C2)!;

  it('renaming, archiving and 撤销 each name the revision they change', async () => {
    const b = chatBridge();
    await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
    choose(TITLE, /重命名/);
    const field = within(topics()).getByRole('textbox', { name: '话题名称' });
    fireEvent.change(field, { target: { value: 'HostLink 心跳' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await within(topics()).findByText('HostLink 心跳');
    choose('HostLink 心跳', '归档');
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(b.of('PUT', `/conversations/${C2}`)).toEqual([
      { expected_version: revision, title: 'HostLink 心跳' },
      { expected_version: revision + 1, archived: true },
      { expected_version: revision + 2, archived: false },
    ]));
    // The topic that was open when archived is open again.
    expect(await screen.findByText(/超时阈值是 1.5 s/, { selector: 'div' })).toBeTruthy();
  });

  it.each(['Enter', 'Escape'])('%s in the title box gives the focus back to its row', async (key) => {
    chatBridge();
    await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
    choose(TITLE, /重命名/);
    fireEvent.keyDown(within(topics()).getByRole('textbox', { name: '话题名称' }), { key });
    await waitFor(() => expect(within(topics()).queryByRole('textbox', { name: '话题名称' })).toBeNull());
    expect(document.activeElement).toBe(within(topics()).getByText(TITLE).closest('[data-topic]'));
  });

  it('撤销 of an archive leaves the user in the topic opened since', async () => {
    await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
    choose(TITLE, '归档');
    await screen.findByRole('button', { name: '撤销' });
    const other = WIRE_CONVERSATIONS.find((c) => !c.archived && !c.active && c.id !== C2 && c.character_id === WIRE_CONVERSATIONS[0]!.character_id)!;
    fireEvent.click(within(topics()).getByText(other.title));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await screen.findByText(`已恢复「${TITLE}」`);
    expect(screen.queryByText(/超时阈值是 1.5 s/, { selector: 'div' })).toBeNull();
  });

  it('a topic is deleted only after its dialog', async () => {
    const b = chatBridge([{ method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) }]);
    await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
    choose(TITLE, /删除/);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(b.of('DELETE', `/conversations/${C2}`)).toEqual([]);
    choose(TITLE, /删除/);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(b.of('DELETE', `/conversations/${C2}`)).toEqual([{ expected_version: revision }]));
  });
});

it('deleting a topic forgets the line that failed to send in it, and lets go of the files it was to take', async () => {
  const file = { handle: 'h-file', displayName: '销量.csv' };
  const b = chatBridge([
    { method: 'POST', path: '/agent/scopes', handler: () => ({ status: 201, body: { scope_id: 'scope-1', unsupported: [] } }) },
    { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) },
    { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 500, body: { error: 'internal' } }) },
    { method: 'DELETE', path: '/conversations/:id', handler: () => ({ status: 200, body: {} }) },
  ], (base) => ({ files: { ...base.files, pickFile: async () => file } }));
  const thread = await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
  fireEvent.click(within(thread).getByRole('button', { name: '附加' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '添加文件或图片' }));
  await within(thread).findByText(file.displayName);
  type(thread, '没发出去');
  press(thread);
  await within(thread).findByRole('button', { name: /重新发送|重试/ });
  choose(TITLE, /删除/);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
  await screen.findByText(`已删除「${TITLE}」`);
  // It gives whether any were still kept.
  expect(forgetFailures(C2)).toBe(false);
  expect(b.of('POST', '/agent/scopes/scope-1/revoke')).toEqual([{ unused: true }]);
});

it('派发任务 pressed again after a lost answer does not start a second job', async () => {
  const keys: Array<string | undefined> = [];
  chatBridge([takesLines(true)], (base) => ({
    agentd: {
      ...base.agentd,
      request: vi.fn(async (method, path, body, headers) => {
        if (path !== '/work' || method !== 'POST') return base.agentd.request(method, path, body, headers);
        keys.push(headers?.['Idempotency-Key']);
        return keys.length === 1 ? { status: 0, body: null, error: { code: 'timeout' } } : { status: 202, body: { id: 'a'.repeat(32) } };
      }) as typeof base.agentd.request,
    },
  }));
  const thread = await mountChat();
  // A foreground run works, so the line gets a side answer with 派发任务 under it.
  const side = await sendLive(thread, '顺便查下', 'line-1');
  const assign = within(side).getByRole('button', { name: /派发任务/ });
  for (const n of [1, 2, 3]) {
    fireEvent.click(assign);
    await waitFor(() => expect(keys).toHaveLength(n));
    await act(async () => {});
  }
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it('the topic search also finds what was said, and a hit opens the chat at that turn though it is pages back', async () => {
  const turn = (id: number, turnId: string, said: string) => ({ ...WIRE_TURNS[0]!, id, turn_id: turnId, user_text: said, reply: '好。', conversation_id: C1 });
  const pages: Record<string, MockResponse> = {
    '': { status: 200, body: { turns: [turn(301, 'new', '按项目分组，不要按日期。')], before: 301 } },
    '301': { status: 200, body: { turns: [turn(200, 'mid', '中午吃什么')], before: 200 } },
    '200': { status: 200, body: { turns: [turn(100, 'old', '去年冬天那只猫叫什么来着')], before: null } },
  };
  chatBridge([
    { method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => pages[query.get('before') ?? '']! },
    { method: 'GET', path: '/history', handler: ({ query }) => ({ status: 200, body: { turns: query.get('q') === '那只猫' ? [turn(100, 'old', '去年冬天那只猫叫什么来着')] : [] } }) },
  ]);
  const thread = await mountChat();
  fireEvent.change(within(topics()).getByRole('textbox', { name: '搜索话题' }), { target: { value: '那只猫' } });
  fireEvent.click(await within(topics()).findByText(/去年冬天那只猫/));
  await waitFor(() => expect(thread.querySelector('[data-sel]')).not.toBeNull());
  expect(within(thread).getByText('去年冬天那只猫叫什么来着')).toBeTruthy();
});

describe('a hit in what was said', () => {
  const turn = (id: number, turnId: string, said: string, reply = '好。') => ({ ...WIRE_TURNS[0]!, id, turn_id: turnId, user_text: said, reply, conversation_id: C1 });
  const hits = (...turns: unknown[]) => ({ method: 'GET' as const, path: '/history', handler: () => ({ status: 200, body: { turns } }) });
  const first: MockResponse = { status: 200, body: { turns: [turn(301, 'new', '按项目分组，不要按日期。')], before: 301 } };
  const search = (q: string) => fireEvent.change(within(topics()).getByRole('textbox', { name: '搜索话题' }), { target: { value: q } });

  it('reads the older page once when that fails, and once more when it is asked for again', async () => {
    const older = (): number => b.calls.filter((x) => x.path.endsWith('before=301')).length;
    const b = chatBridge([
      // A loop of reads hangs here instead of filling the test's time.
      { method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => (!query.get('before') ? first : older() > 5 ? new Promise<MockResponse>(() => {}) : { status: 500, body: { error: 'internal' } }) },
      hits(turn(100, 'old', '去年冬天那只猫')),
    ]);
    await mountChat();
    search('那只猫');
    fireEvent.click(await within(topics()).findByText(/去年冬天那只猫/));
    await waitFor(() => expect(older()).toBe(1));
    await act(() => new Promise((r) => setTimeout(r, 200)));
    expect(older()).toBe(1);
    fireEvent.click(within(topics()).getByText(/去年冬天那只猫/));
    await waitFor(() => expect(older()).toBe(2));
  });

  it('says that the turn is gone once the topic is read to its start', async () => {
    chatBridge([
      { method: 'GET', path: '/conversations/:id/turns', handler: ({ query }) => (query.get('before') ? { status: 200, body: { turns: [turn(200, 'mid', '中午吃什么')], before: null } } : first) },
      hits(turn(100, 'old', '去年冬天那只猫')),
    ]);
    await mountChat();
    search('那只猫');
    fireEvent.click(await within(topics()).findByText(/去年冬天那只猫/));
    expect(await screen.findByText(/这一轮已不在/)).toBeTruthy();
  });

  it('shows the word that was found, and her reply where the user typed nothing', async () => {
    chatBridge([hits(turn(100, 'a', '前面先说了很长很长的一段别的事情，后来才说到猫粮放在柜子里'), turn(90, 'b', '', '摸摸头，猫粮快没了'))]);
    await mountChat();
    search('猫粮 柜子');
    expect(await within(topics()).findByText(/^….{4}猫粮放在柜子里/)).toBeTruthy();
    expect(within(topics()).getByText(/^摸摸头，猫粮快没了/)).toBeTruthy();
  });

  it('does not say nothing was found while the search failed or cannot run', async () => {
    let fails = true;
    const b = chatBridge([{ method: 'GET', path: '/history', handler: () => (fails ? { status: 500, body: { error: 'internal' } } : { status: 200, body: { turns: [turn(100, 'old', '去年冬天那只猫')] } }) }]);
    await mountChat();
    search('猫');
    expect(await within(topics()).findByText(/至少要两个字/)).toBeTruthy();
    expect(b.calls.some((x) => x.path.startsWith('/history'))).toBe(false);
    search('那只猫');
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(within(topics()).queryByText(/未找到/)).toBeNull();
    fails = false;
    fireEvent.click(retry);
    expect(await within(topics()).findByText(/去年冬天那只猫/)).toBeTruthy();
  });
});

it('a topic that changed under its open dialog is deleted as it is now, and a refusal goes with the next success', async () => {
  let revision = 1, refuse = true;
  const b = chatBridge([
    { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS.map((c) => (c.id === C2 ? { ...c, revision } : c)), busy: false } }) },
    { method: 'DELETE', path: '/conversations/:id', handler: ({ body }) => (refuse ? { status: 409, body: { error: 'busy' } } : (body as { expected_version: number }).expected_version === revision ? { status: 200, body: { deleted: true } } : { status: 409, body: { error: 'version_conflict' } }) },
  ]);
  await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
  const confirm = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
  choose(TITLE, /删除/);
  confirm();
  await screen.findByText(/未能删除/);
  choose(TITLE, /删除/);
  revision = 2;
  refuse = false;
  await act(async () => b.emit('conversation', { action: 'settled', conversation_id: C2 }));
  confirm();
  await screen.findByText(`已删除「${TITLE}」`);
  expect(screen.queryByText(/未能删除/)).toBeNull();
});
