import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { WireTurn } from '../../src/domain';
import type { MockResponse } from '../../src/mock';
import { WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { C1, C2 } from '../../src/mock/fixtures/ids';
import { chatBridge, mountChat, press, sendLive, takesLines, topics, type } from './chatPage';
import { WIRE_TURNS } from './chatTurns';
import { forgetFailures } from '../../src/pages/chat/useSendState';

const TITLE = 'HostLink 断线排查';
const choose = (title: string, name: RegExp | string) => {
  fireEvent.contextMenu(within(topics()).getByText(title), { clientX: 40, clientY: 60 });
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
};

it('older turns load on demand, and a line that ends meanwhile stays shown', async () => {
  const older: WireTurn = { ...WIRE_TURNS[0]!, id: 120, turn_id: 'tr1', user_text: '上周的周报也在吗？', reply: '在。' };
  const oldest: WireTurn = { ...WIRE_TURNS[0]!, id: 50, turn_id: 'tr0', user_text: '上个月的也要', reply: '找到了。' };
  const later: WireTurn = { ...WIRE_TURNS[1]!, id: 310, turn_id: 'line-new', user_text: '再加一份月报', reply: '好的。' };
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

it('deleting a topic forgets the line that failed to send in it', async () => {
  chatBridge([
    { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) },
    { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 500, body: { error: 'internal' } }) },
    { method: 'DELETE', path: '/conversations/:id', handler: () => ({ status: 200, body: {} }) },
  ]);
  const thread = await mountChat(`&demo=history&conv=${C2}`, /超时阈值是 1.5 s/);
  type(thread, '没发出去');
  press(thread);
  await within(thread).findByRole('button', { name: /重新发送|重试/ });
  choose(TITLE, /删除/);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
  await screen.findByText(`已删除「${TITLE}」`);
  // It gives whether any were still kept.
  expect(forgetFailures(C2)).toBe(false);
});

it('派发任务 pressed again after a lost answer does not start a second job', async () => {
  const keys: Array<string | undefined> = [];
  chatBridge([takesLines()], (base) => ({
    agentd: {
      ...base.agentd,
      request: vi.fn(async (method, path, body, headers) => {
        if (path !== '/agent/jobs' || method !== 'POST') return base.agentd.request(method, path, body, headers);
        keys.push(headers?.['Idempotency-Key']);
        return keys.length === 1 ? { status: 0, body: null, error: { code: 'timeout' } } : { status: 202, body: { job_id: 'a'.repeat(32) } };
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
